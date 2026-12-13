#!/bin/bash
# Release step, run by build-prebuilds.mjs inside Red Hat's UBI 8 image (glibc 2.28): compiles the
# SQLite module of the installed better-sqlite3 version from its bundled source, unmodified.
# Mounts: /in/better-sqlite3 and /in/node-addon-api (read-only), /opt/node (Node 22), /out.
set -euo pipefail
dnf -q -y install gcc-toolset-13-gcc-c++ gcc-toolset-13-libstdc++-devel make python39 binutils >/tmp/dnf 2>&1 || { cat /tmp/dnf; exit 1; }
set +u; source /opt/rh/gcc-toolset-13/enable; set -u
export PATH="/opt/node/bin:$PATH" PYTHON=python3.9 LDFLAGS="-static-libstdc++ -static-libgcc"
mkdir -p /w/node_modules
cp -R /in/better-sqlite3 /in/node-addon-api /w/node_modules/
cd /w/node_modules/better-sqlite3
rm -rf build
node /opt/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --release --force_build=1 --nodedir=/opt/node -j max >/tmp/build 2>&1 || { tail -40 /tmp/build; exit 1; }
strip -s build/Release/better_sqlite3.node
needs=$(objdump -T build/Release/better_sqlite3.node | grep -oE 'GLIBC_[0-9.]+' | sort -uV | tail -1)
[ "$(printf '%s\nGLIBC_2.28\n' "$needs" | sort -V | tail -1)" = GLIBC_2.28 ] || { echo "built module needs $needs"; exit 1; }
cp build/Release/better_sqlite3.node /out/better_sqlite3.node
node -e '
  const Database = require("/w/node_modules/better-sqlite3");
  const version = options => new Database(":memory:", options).prepare("SELECT sqlite_version()").pluck().get();
  console.log("better-sqlite3", require("/w/node_modules/better-sqlite3/package.json").version, "SQLite", version({ nativeBinding: "/out/better_sqlite3.node" }));'
