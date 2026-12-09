"""Paramiko SSH/SFTP remote nut-client deployer (with TOFU host-key pinning) and shutdown executor."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import hmac
import secrets
import shlex

import paramiko

from app.database import compute_openssh_fingerprint
from app.models.schemas import validate_safe_shutdown_command
from app.nut.parser import _ensure_ident, _ensure_safe_token
from app.services.ssh_keys import load_paramiko_pkey


@dataclass(slots=True)
class SshDeployResult:
    ok: bool
    steps: list[str] = field(default_factory=list)
    error: str | None = None
    observed_host_key: str = ""


class _TofuOrPinnedHostKeyPolicy(paramiko.MissingHostKeyPolicy):
    """Trust-On-First-Use (TOFU) or strict pinned SSH host-key verification policy."""

    def __init__(self, expected_host_key: str = "") -> None:
        self.expected_host_key = (expected_host_key or "").strip()
        self.observed_host_key: str = ""

    def missing_host_key(self, client: paramiko.SSHClient, hostname: str, key: paramiko.PKey) -> None:
        candidate = f"{key.get_name()} {key.get_base64()}".strip()
        if self.expected_host_key:
            if not hmac.compare_digest(candidate, self.expected_host_key):
                exp_fp = compute_openssh_fingerprint(self.expected_host_key) or "pinned key"
                got_fp = compute_openssh_fingerprint(candidate) or "presented key"
                raise paramiko.SSHException(
                    f"SSH host key mismatch for {hostname} (expected {exp_fp}, got {got_fp}). "
                    "Possible MITM or server reinstall — reset the pinned SSH host key in WebNUT if intentional."
                )
        self.observed_host_key = candidate


def build_remote_client_files(
    server_host: str,
    nut_port: int,
    ups_name: str,
    username: str,
    password: str,
    final_delay: int = 5,
    shutdown_cmd: str = "/sbin/shutdown -h +0",
) -> tuple[str, str]:
    """Build validated nut.conf and upsmon.conf for a secondary NUT client pointing at WebNUT Repeater."""
    safe_server = _ensure_safe_token(server_host, "server_host", allow_spaces=False)
    safe_ups = _ensure_ident(ups_name, "ups_name")
    safe_user = _ensure_ident(username, "username")
    safe_pass = _ensure_safe_token(password, "password", allow_spaces=False)
    safe_shutdown = validate_safe_shutdown_command(shutdown_cmd or "/sbin/shutdown -h +0")

    nut_conf = "# Managed by WebNUT SSH Deployer\nMODE=netclient\n"
    host_port = safe_server if int(nut_port) == 3493 else f"{safe_server}:{int(nut_port)}"
    escaped_shutdown = safe_shutdown.replace('"', '\\"')
    upsmon_conf = "\n".join(
        [
            "# Managed by WebNUT SSH Deployer",
            f"MONITOR {safe_ups}@{host_port} 1 {safe_user} {safe_pass} secondary",
            "MINSUPPLIES 1",
            f'SHUTDOWNCMD "{escaped_shutdown}"',
            "POLLFREQ 5",
            "POLLFREQALERT 5",
            "HOSTSYNC 15",
            "DEADTIME 15",
            "POWERDOWNFLAG /etc/killpower",
            f"FINALDELAY {int(final_delay)}",
            "NOTIFYFLAG ONLINE SYSLOG+WALL",
            "NOTIFYFLAG ONBATT SYSLOG+WALL",
            "NOTIFYFLAG LOWBATT SYSLOG+WALL",
            "NOTIFYFLAG FSD SYSLOG+WALL",
            "NOTIFYFLAG COMMOK SYSLOG+WALL",
            "NOTIFYFLAG COMMBAD SYSLOG+WALL",
            "NOTIFYFLAG SHUTDOWN SYSLOG+WALL",
        ]
    ) + "\n"
    return nut_conf, upsmon_conf


def _exec_cmd(
    client: paramiko.SSHClient,
    command: str,
    sudo_password: str = "",
    timeout: float = 120.0,
) -> tuple[int, str, str]:
    stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
    if sudo_password:
        stdin.write(sudo_password + "\n")
        stdin.flush()
    stdin.channel.shutdown_write()
    rc = stdout.channel.recv_exit_status()
    out = stdout.read().decode("utf-8", errors="replace").strip()
    err = stderr.read().decode("utf-8", errors="replace").strip()
    return rc, out, err


def _connect_ssh_client(
    client: paramiko.SSHClient,
    *,
    host: str,
    port: int,
    username: str,
    password: str = "",
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
    timeout: float = 15.0,
) -> str:
    policy = _TofuOrPinnedHostKeyPolicy(expected_host_key=expected_host_key)
    client.set_missing_host_key_policy(policy)
    if ssh_auth_type == "key":
        pkey = load_paramiko_pkey(private_key_pem)
        client.connect(
            hostname=host,
            port=port,
            username=username,
            pkey=pkey,
            timeout=timeout,
            look_for_keys=False,
            allow_agent=False,
        )
    else:
        client.connect(
            hostname=host,
            port=port,
            username=username,
            password=password,
            timeout=timeout,
            look_for_keys=False,
            allow_agent=False,
        )
    return policy.observed_host_key


def _deploy_sync(
    host: str,
    port: int,
    ssh_username: str,
    ssh_password: str,
    sudo_password: str,
    server_host: str,
    nut_port: int,
    ups_name: str,
    nut_username: str,
    nut_password: str,
    final_delay: int,
    shutdown_cmd: str,
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
) -> SshDeployResult:
    steps: list[str] = []
    client = paramiko.SSHClient()
    effective_sudo = sudo_password or ssh_password
    is_root = ssh_username.strip() == "root"
    observed_key = ""
    staging_dir = f"/tmp/.webnut-stage-{secrets.token_hex(12)}"

    def run_priv(cmd: str, timeout: float = 120.0) -> tuple[int, str, str]:
        if is_root:
            return _exec_cmd(client, cmd, "", timeout=timeout)
        quoted = shlex.quote(cmd)
        if effective_sudo:
            return _exec_cmd(client, f"sudo -S -p '' sh -c {quoted}", effective_sudo, timeout=timeout)
        return _exec_cmd(client, f"sudo -n sh -c {quoted}", "", timeout=timeout)

    try:
        nut_conf, upsmon_conf = build_remote_client_files(
            server_host=server_host,
            nut_port=nut_port,
            ups_name=ups_name,
            username=nut_username,
            password=nut_password,
            final_delay=final_delay,
            shutdown_cmd=shutdown_cmd,
        )

        observed_key = _connect_ssh_client(
            client,
            host=host,
            port=port,
            username=ssh_username,
            password=ssh_password,
            ssh_auth_type=ssh_auth_type,
            private_key_pem=private_key_pem,
            expected_host_key=expected_host_key,
            timeout=15.0,
        )
        steps.append(f"Connected via SSH ({ssh_auth_type}) to {ssh_username}@{host}:{port}")

        # Detect OS family (/etc/nut vs /etc/ups)
        _, os_rel, _ = _exec_cmd(client, "cat /etc/os-release 2>/dev/null || true", timeout=10.0)
        os_lower = os_rel.lower()
        is_rhel = any(x in os_lower for x in ("rhel", "rocky", "almalinux", "centos", "fedora"))
        etc_dir = "/etc/ups" if is_rhel else "/etc/nut"
        steps.append(f"Detected target NUT config directory: {etc_dir}")

        # Install nut-client if upsmon is missing
        rc_chk, _, _ = _exec_cmd(client, "command -v upsmon >/dev/null 2>&1", timeout=10.0)
        if rc_chk != 0:
            if is_rhel:
                install_cmd = "dnf install -y nut-client || yum install -y nut-client"
            else:
                install_cmd = "DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nut-client"
            rc_inst, _, err_inst = run_priv(install_cmd, timeout=180.0)
            if rc_inst != 0:
                return SshDeployResult(
                    ok=False,
                    steps=steps,
                    error=f"Failed to install nut-client: {err_inst}",
                    observed_host_key=observed_key,
                )
            steps.append("Installed nut-client package on remote host")
        else:
            steps.append("nut-client (upsmon) already installed on remote host")

        # Create private 0700 staging directory before SFTP upload so secrets are never world-readable
        rc_mk, _, err_mk = _exec_cmd(
            client,
            f"umask 077 && mkdir -m 700 {shlex.quote(staging_dir)}",
            timeout=10.0,
        )
        if rc_mk != 0:
            return SshDeployResult(
                ok=False,
                steps=steps,
                error=f"Failed to create private remote staging directory: {err_mk}",
                observed_host_key=observed_key,
            )

        tmp_nut = f"{staging_dir}/nut.conf"
        tmp_upsmon = f"{staging_dir}/upsmon.conf"
        sftp = client.open_sftp()
        try:
            with sftp.file(tmp_nut, "w") as fh:
                fh.write(nut_conf)
            try:
                sftp.chmod(tmp_nut, 0o600)
            except Exception:
                pass
            with sftp.file(tmp_upsmon, "w") as fh:
                fh.write(upsmon_conf)
            try:
                sftp.chmod(tmp_upsmon, 0o600)
            except Exception:
                pass
        finally:
            sftp.close()
        steps.append("Uploaded nut.conf and upsmon.conf to mode-0700 staging directory via SFTP")

        apply_cmd = (
            f"mkdir -p {etc_dir} && "
            f"mv {shlex.quote(tmp_nut)} {etc_dir}/nut.conf && "
            f"mv {shlex.quote(tmp_upsmon)} {etc_dir}/upsmon.conf && "
            f"rmdir {shlex.quote(staging_dir)} 2>/dev/null || true && "
            f"(chown root:nut {etc_dir}/nut.conf {etc_dir}/upsmon.conf 2>/dev/null || true) && "
            f"chmod 640 {etc_dir}/nut.conf {etc_dir}/upsmon.conf && "
            "systemctl enable --now nut-monitor && "
            "systemctl restart nut-monitor && "
            "systemctl is-active nut-monitor"
        )
        rc_app, out_app, err_app = run_priv(apply_cmd, timeout=60.0)
        if rc_app != 0:
            try:
                _exec_cmd(client, f"rm -rf {shlex.quote(staging_dir)}", timeout=5.0)
            except Exception:
                pass
            return SshDeployResult(
                ok=False,
                steps=steps,
                error=err_app or out_app or f"Remote service setup exited with {rc_app}",
                observed_host_key=observed_key,
            )
        steps.append(
            f"Applied permissions, enabled & started nut-monitor ({out_app or 'active'})"
        )
        return SshDeployResult(ok=True, steps=steps, observed_host_key=observed_key)
    except Exception as exc:
        try:
            _exec_cmd(client, f"rm -rf {shlex.quote(staging_dir)}", timeout=5.0)
        except Exception:
            pass
        return SshDeployResult(ok=False, steps=steps, error=str(exc), observed_host_key=observed_key)
    finally:
        client.close()


async def deploy_nut_client_ssh(**kwargs) -> SshDeployResult:
    """Deploy nut-client configuration to a remote host via SSH/SFTP asynchronously."""
    return await asyncio.to_thread(_deploy_sync, **kwargs)


def _test_ssh_sync(
    host: str,
    port: int,
    username: str,
    password: str,
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
) -> tuple[bool, str, str]:
    client = paramiko.SSHClient()
    observed_key = ""
    try:
        observed_key = _connect_ssh_client(
            client,
            host=host,
            port=port,
            username=username,
            password=password,
            ssh_auth_type=ssh_auth_type,
            private_key_pem=private_key_pem,
            expected_host_key=expected_host_key,
            timeout=10.0,
        )
        rc, out, err = _exec_cmd(client, "uname -sr", timeout=10.0)
        if rc == 0:
            fp_note = (
                f", host key {compute_openssh_fingerprint(observed_key)}"
                if observed_key
                else ""
            )
            return True, f"SSH OK ({ssh_auth_type}: {out}{fp_note})", observed_key
        return False, err or f"SSH command exited with {rc}", observed_key
    except Exception as exc:
        return False, str(exc), observed_key
    finally:
        client.close()


async def test_ssh_connection(
    host: str,
    port: int,
    username: str,
    password: str,
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
) -> tuple[bool, str, str]:
    return await asyncio.to_thread(
        _test_ssh_sync,
        host,
        port,
        username,
        password,
        ssh_auth_type,
        private_key_pem,
        expected_host_key,
    )


def _shutdown_ssh_sync(
    host: str,
    port: int,
    username: str,
    password: str,
    sudo_password: str,
    shutdown_cmd: str,
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
) -> tuple[bool, str]:
    client = paramiko.SSHClient()
    try:
        safe_cmd = validate_safe_shutdown_command(shutdown_cmd or "sudo -S shutdown -h now")
        _connect_ssh_client(
            client,
            host=host,
            port=port,
            username=username,
            password=password,
            ssh_auth_type=ssh_auth_type,
            private_key_pem=private_key_pem,
            expected_host_key=expected_host_key,
            timeout=10.0,
        )
        effective_sudo = sudo_password or password
        rc, out, err = _exec_cmd(
            client,
            safe_cmd,
            effective_sudo if ("sudo" in safe_cmd and effective_sudo) else "",
            timeout=15.0,
        )
        if rc == 0 or "closed" in err.lower():
            return True, out or "Remote shutdown command dispatched"
        return False, err or out or f"Shutdown command exited with {rc}"
    except Exception as exc:
        return False, str(exc)
    finally:
        client.close()


async def execute_ssh_shutdown(
    host: str,
    port: int,
    username: str,
    password: str,
    sudo_password: str = "",
    shutdown_cmd: str = "sudo -S shutdown -h now",
    ssh_auth_type: str = "password",
    private_key_pem: str = "",
    expected_host_key: str = "",
) -> tuple[bool, str]:
    return await asyncio.to_thread(
        _shutdown_ssh_sync,
        host,
        port,
        username,
        password,
        sudo_password,
        shutdown_cmd,
        ssh_auth_type,
        private_key_pem,
        expected_host_key,
    )
