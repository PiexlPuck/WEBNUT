# Stage 1: Build Frontend
FROM node:22-bookworm-slim AS frontend-builder

WORKDIR /frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Build libusb-1.0 with --disable-udev + multi-bus usbfs fallback
# Debian's stock libusb-1.0-0 is compiled with libudev, which returns 0 USB buses
# ("no USB buses found") whenever Rootless Docker / LXC strips /sys inside the
# container—even when /dev/bus/usb is mounted and read/write accessible.
# Compiling Debian's libusb-1.0 source with --disable-udev keeps fast sysfs +
# kernel netlink enumeration when /sys/bus/usb/devices is present and transparently
# falls back to direct /dev/bus/usb (usbfs) enumeration when /sys is absent.
FROM python:3.12-slim-bookworm AS libusb-builder

RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        ca-certificates \
        dpkg-dev \
        file \
    && mkdir -p /tmp/libusb-src /out \
    && cd /tmp/libusb-src \
    && apt-get source libusb-1.0 \
    && python3 - << 'PY'
import glob, pathlib

matches = glob.glob("/tmp/libusb-src/libusb-1.0-*/libusb/os/linux_usbfs.c")
assert len(matches) == 1, f"Expected 1 linux_usbfs.c, found {matches}"
p = pathlib.Path(matches[0])
src = p.read_text(encoding="utf-8")

# 1. Probe /sys/bus/usb/devices (SYSFS_DEVICE_PATH) rather than /sys so partial
#    or overlayfs /sys trees cleanly fall back to /dev/bus/usb scanning.
old_statfs = "r = statfs(SYSFS_MOUNT_PATH, &statfsbuf);"
new_statfs = "r = statfs(SYSFS_DEVICE_PATH, &statfsbuf);"
assert old_statfs in src, "SYSFS_MOUNT_PATH statfs pattern not found"
src = src.replace(old_statfs, new_statfs, 1)

# 2. Do not fail usbfs_scan_busdir() when an opened bus directory contains only
#    unreadable (e.g. 0600 root-hub) nodes, so remaining USB buses still scan.
old_busdir = """\tif (!dir) {
\t\tusbi_err(ctx, "opendir '%s' failed, errno=%d", dirpath, errno);
\t\t/* FIXME: should handle valid race conditions like hub unplugged
\t\t * during directory iteration - this is not an error */
\t\treturn r;
\t}"""
new_busdir = old_busdir + "\n\tr = 0;"
assert old_busdir in src, "usbfs_scan_busdir opendir block not found"
src = src.replace(old_busdir, new_busdir, 1)

p.write_text(src, encoding="utf-8")
PY
RUN cd /tmp/libusb-src/libusb-1.0-* \
    && MULTIARCH="$(dpkg-architecture -qDEB_HOST_MULTIARCH)" \
    && ./configure \
        --prefix=/usr \
        --libdir="/usr/lib/${MULTIARCH}" \
        --disable-udev \
        --disable-static \
    && make -j"$(nproc)" \
    && make DESTDIR=/out install

# Stage 3: Runtime Container (Python + NUT + supervisord)
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=UTC \
    WEBNUT_ROLE=main \
    WEB_PORT=8765 \
    NUT_PORT=3493 \
    WEBNUT_NUT_ACTIVE=true \
    WEBNUT_IP_CHECKER_ENABLED=false \
    WEBNUT_INTERNAL_NUT_PORT=3494 \
    WEBNUT_DATA_DIR=/app/data \
    WEBNUT_NUT_DIR=/etc/nut \
    WEBNUT_STATIC_DIR=/app/static \
    WEBNUT_SUPERVISOR_CONF=/etc/supervisord.conf

RUN apt-get update && apt-get install -y --no-install-recommends \
    nut \
    nut-server \
    nut-client \
    nut-snmp \
    libnutscan2 \
    libusb-1.0-0 \
    usbutils \
    supervisor \
    iputils-ping \
    iproute2 \
    net-tools \
    curl \
    tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY --from=libusb-builder /out/usr/lib/ /usr/lib/
RUN ldconfig

WORKDIR /app

COPY backend/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY backend/app /app/app
COPY VERSION /app/VERSION
COPY hacs.json /app/ha_integration/hacs.json
COPY custom_components/webnut /app/ha_integration/webnut
COPY firmware/esp32-s3-satellite /app/firmware/esp32-s3-satellite
COPY --from=frontend-builder /frontend/dist /app/static
COPY docker/supervisord.conf /etc/supervisord.conf
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh

RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh \
    && chmod +x /usr/local/bin/entrypoint.sh \
    && mkdir -p /app/data /etc/nut /run/nut /var/run/nut

EXPOSE 8765 3493

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${WEB_PORT}/api/health" || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
