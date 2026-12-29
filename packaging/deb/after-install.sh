#!/bin/bash

install_link() {
    local cmd="$1"
    local target='/opt/${sanitizedProductName}/${executable}'
    if type update-alternatives >/dev/null 2>&1; then
        # Remove previous link if it doesn't use update-alternatives
        if [ -L "/usr/bin/$cmd" -a -e "/usr/bin/$cmd" -a "$(readlink "/usr/bin/$cmd")" != "/etc/alternatives/$cmd" ]; then
            rm -f "/usr/bin/$cmd"
        fi
        update-alternatives --install "/usr/bin/$cmd" "$cmd" "$target" 100 || ln -sf "$target" "/usr/bin/$cmd"
    else
        ln -sf "$target" "/usr/bin/$cmd"
    fi
}

install_link '${executable}'
install_link 'hcode'
install_link 'hasilan-code'

# Check if user namespaces are supported by the kernel and working with a quick test:
if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # Use SUID chrome-sandbox only on systems without user namespaces:
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

# Install apparmor profile (Ubuntu 24+).
if apparmor_status --enabled > /dev/null 2>&1; then
    APPARMOR_PROFILE_SOURCE='/opt/${sanitizedProductName}/resources/apparmor-profile'
    APPARMOR_PROFILE_TARGET='/etc/apparmor.d/${executable}'
    if apparmor_parser --skip-kernel-load --debug "$APPARMOR_PROFILE_SOURCE" > /dev/null 2>&1; then
        cp -f "$APPARMOR_PROFILE_SOURCE" "$APPARMOR_PROFILE_TARGET"
        if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
            apparmor_parser --replace --write-cache --skip-read-cache "$APPARMOR_PROFILE_TARGET"
        fi
    else
        echo "Skipping the installation of the AppArmor profile as this version of AppArmor does not seem to support the bundled profile"
    fi
fi
