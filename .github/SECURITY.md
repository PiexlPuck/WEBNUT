# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `3.6.x` | ✅ Yes |
| `< 3.6` | ❌ Please upgrade via `./scripts/install.sh --update` |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as Web UI authentication bypasses, Fernet secret handling, SSH deployment command injection, or ESP32-S3 E2EE protocol flaws).

Instead, report vulnerabilities privately through **[GitHub Private Vulnerability Reporting](https://github.com/PiexlPuck/WEBNUT/security/advisories/new)**.

Please include:
1. Affected WebNUT / ESP32-S3 firmware version and deployment configuration.
2. Step-by-step reproduction or proof-of-concept.
3. Potential impact (LAN-only vs remote, authenticated vs unauthenticated).
