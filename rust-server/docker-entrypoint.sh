#!/bin/sh
set -eu
legacy=/opt/node-tools/data
current=/opt/super-toolbox/data
if [ -z "${SUPER_TOOLBOX_DATA+x}${NODE_TOOLS_DATA+x}" ] && [ -d "$legacy" ]; then
    current_files=$(ls -A "$current")
    legacy_files=$(ls -A "$legacy")
    if [ -z "$current_files" ] && [ -n "$legacy_files" ]; then
        export SUPER_TOOLBOX_DATA="$legacy"
        if [ "${HOME:-}" = "$current" ]; then export HOME="$legacy"; fi
    fi
fi
exec /opt/super-toolbox/super-toolbox-server "$@"
