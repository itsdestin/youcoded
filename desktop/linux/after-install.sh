#!/bin/sh
# Runs after the deb / rpm / pacman package is installed: puts `youcoded-superhost` on the PATH so the command works as typed.
# A link, not a copy: the wrapper finds the app by its own real location. Never touches anything else.
ln -sf /opt/YouCoded/youcoded-superhost /usr/bin/youcoded-superhost 2>/dev/null || true
