#!/bin/bash

if [ "$1" = "upgrade" ]; then
    exit 0
fi

remove_link() {
    local cmd="$1"
    local target='/opt/${sanitizedProductName}/${executable}'
    if type update-alternatives >/dev/null 2>&1; then
        update-alternatives --remove "$cmd" "$target" || true
    else
        rm -f "/usr/bin/$cmd"
    fi
}

remove_link '${executable}'
remove_link 'hcode'
remove_link 'hasilan-code'

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
    if apparmor_status --enabled > /dev/null 2>&1; then
        if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
            apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
        fi
    fi
    rm -f "$APPARMOR_PROFILE_DEST"
fi
