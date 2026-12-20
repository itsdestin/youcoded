#!/bin/sh
# Runs after the package is removed (and during an upgrade, when the install script recreates it): drops only the link made by after-install.sh.
rm -f /usr/bin/youcoded-superhost 2>/dev/null || true
