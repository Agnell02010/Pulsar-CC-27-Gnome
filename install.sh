#!/usr/bin/env bash
#
# Pulsar CC 27 - installer for the MacOS-style Control Center
# Copyright (C) 2026 Agnell02010
# License: GPL-2.0-or-later
#
set -euo pipefail

UUID="macos-control-centre-lg@pulsar.local"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_SRC="$SRC_DIR/$UUID"
EXT_DST="$HOME/.local/share/gnome-shell/extensions/$UUID"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/pulsar-cc"

# --- colors ---
if [ -t 1 ]; then
  B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; C=$'\e[36m'; N=$'\e[0m'
else
  B=""; G=""; Y=""; R=""; C=""; N=""
fi
ok()   { echo "${G}  ok${N}  $*"; }
warn() { echo "${Y}  !!${N}  $*"; }
err()  { echo "${R}  xx${N}  $*" >&2; }
info() { echo "${C}  ..${N}  $*"; }

echo
echo "${B}Pulsar CC 27 — MacOS-style Control Center${N}"
echo "-----------------------------------------------"
echo

# ---------------------------------------------------------------- checks
if ! command -v gnome-extensions >/dev/null 2>&1; then
  err "'gnome-extensions' not found: this does not look like GNOME Shell."
  exit 1
fi

SHELL_VER="$(gnome-shell --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)"
if [ -n "${SHELL_VER:-}" ]; then
  info "GNOME Shell detected: version $SHELL_VER"
  if [ "$SHELL_VER" -lt 45 ] 2>/dev/null; then
    warn "This extension targets GNOME Shell 50 or 51: on $SHELL_VER it may not work."
  fi
else
  warn "Could not determine the GNOME Shell version."
fi

if [ ! -d "$EXT_SRC" ]; then
  err "Extension folder not found: $EXT_SRC"
  err "Run this script from the project folder."
  exit 1
fi

# ------------------------------------------------------- copy extension
echo
info "Copying the extension to ${B}$EXT_DST${N}"
mkdir -p "$(dirname "$EXT_DST")"
rm -rf "$EXT_DST"
cp -r "$EXT_SRC" "$EXT_DST"
ok "Extension copied ($(find "$EXT_DST" -type f | wc -l) files)"

# --------------------------------------------------------- compile schema
# The layout schema ships with the Pulsar OS layout (rows, spans and order)
# as its default. Only an existing user layout in dconf overrides it.
if command -v glib-compile-schemas >/dev/null 2>&1; then
  if glib-compile-schemas "$EXT_DST/schemas" 2>/dev/null; then
    ok "Layout schema compiled"
  else
    warn "glib-compile-schemas failed; keeping the pre-built schema."
  fi
fi

# ----------------------------------------------------------- default files
# Same animation curve, jiggle and weather place used in Pulsar OS. Existing
# files are kept, so re-running the installer does not discard user tweaks.
echo
info "Installing default configuration in $CONFIG_DIR"
mkdir -p "$CONFIG_DIR"
for f in animazione.json posizione.json preferiti.json; do
  if [ -f "$SRC_DIR/config/$f" ]; then
    if [ ! -f "$CONFIG_DIR/$f" ]; then
      cp "$SRC_DIR/config/$f" "$CONFIG_DIR/$f"
      ok "Default $f installed"
    else
      info "$f already present, kept"
    fi
  fi
done

# ------------------------------------------------------------- enabling
if gnome-extensions enable "$UUID" 2>/dev/null; then
  ok "Extension enabled"
else
  warn "Could not enable it automatically."
  warn "Do it by hand:  gnome-extensions enable $UUID"
fi

# ------------------------------------------------- stock control centre
# Pulsar OS still ships an older Control Centre with its own Notification
# Center. Two Control Centres fight for the same Quick Settings, and the old
# drawer is what makes a fresh machine look different: disable it.
STOCK_CC="macos-control-centre@pulsar.local"
if gnome-extensions list 2>/dev/null | grep -qx "$STOCK_CC"; then
  if gnome-extensions disable "$STOCK_CC" 2>/dev/null; then
    ok "Stock Control Centre disabled (it shipped the old Notification Center)"
  else
    warn "Disable the stock Control Centre by hand:"
    warn "  gnome-extensions disable $STOCK_CC"
  fi
fi

# ---------------------------------------------------------- Liquid Glass
echo
if gnome-extensions list 2>/dev/null | grep -q '^liquid-glass@'; then
  ok "Liquid Glass extension found"
  info "The Pulsar Liquid Glass repo ships the tuned glass levels as defaults."
else
  warn "Liquid Glass extension NOT found."
  warn "Without it the Control Center still works, just without the glass look."
  warn "Install it from https://github.com/Agnell02010/Pulsar-Liquid-Glass"
fi

# --------------------------------------------------- desktop launchers
# Written here, from $SRC_DIR, so a clone on any machine records that machine's
# own paths instead of someone else's home directory. They live in the repo
# (liquid-glass/*.sh), so there is a single source of truth and re-running this
# installer keeps them in sync.
echo
info "Creating the Liquid Glass launchers in ~/.local/share/applications"
APPS_DIR="$HOME/.local/share/applications"
LG_APPLICA="$SRC_DIR/liquid-glass/applica-profilo.sh"
LG_SCEGLI="$SRC_DIR/liquid-glass/scegli-blur.sh"

mkdir -p "$APPS_DIR"

# Args: file, Name, Comment, Icon, Exec (quoted by the caller when needed).
launcher() {
  printf '%s\n' \
    "[Desktop Entry]" \
    "Type=Application" \
    "Name=$2" \
    "Comment=$3" \
    "Exec=$5" \
    "Icon=$4" \
    "Terminal=true" \
    "Categories=Settings;" > "$APPS_DIR/$1"
  ok "$2"
}

if [ -x "$LG_APPLICA" ] && [ -x "$LG_SCEGLI" ]; then
  launcher "Liquid Glass - livello blur.desktop" \
    "Liquid Glass: livello blur" \
    "Choose the Liquid Glass blur level (0-3)" \
    "preferences-system" "\"$LG_SCEGLI\""
  launcher "Liquid Glass - BLUR.desktop" \
    "Liquid Glass: profilo BLUR" \
    "Apply the profile with blur" \
    "preferences-system" "\"$LG_APPLICA\" 3"
  launcher "Liquid Glass - NO BLUR.desktop" \
    "Liquid Glass: profilo NO BLUR" \
    "Apply the profile without blur" \
    "preferences-system" "\"$LG_APPLICA\" 0"
  launcher "Liquid Glass - Salva.desktop" \
    "Liquid Glass: salva profilo" \
    "Save the current settings" \
    "document-save" "\"$LG_APPLICA\" salva"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPS_DIR" 2>/dev/null || true
  fi
else
  warn "liquid-glass/*.sh not found: launchers not created."
fi

# --------------------------------------------------------------- finish
echo
echo "-----------------------------------------------"
echo "${G}${B}Installation completed!${N}"
echo
echo "  ${B}Now log out and back in (logout/login).${N}"
echo "  On Wayland this is required for GNOME to load the extension."
echo
echo "  After login press  ${B}Super+S${N}  to open the Control Center."
echo
echo "  More info in README.md"
echo
