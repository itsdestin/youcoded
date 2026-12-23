#!/usr/bin/env bash
# Checks every packaged Mac app under release/: (1) codesign --verify --deep --strict, (2) the
# signing identifier equals the bundle id, (3) the Office converter is signed. electron-builder
# can silently skip signing, which ships an app macOS calls broken. Run from desktop/.
# CODESIGN / PLISTBUDDY overrides are for tests only.
set -euo pipefail

CODESIGN="${CODESIGN:-codesign}"
PLISTBUDDY="${PLISTBUDDY:-/usr/libexec/PlistBuddy}"
XCRUN="${XCRUN:-xcrun}"
SPCTL="${SPCTL:-spctl}"
RELEASE_DIR="${1:-release}"

# WHY: a valid ad-hoc seal is sufficient for dev, but is NOT evidence of Apple trust.
# Trusted workflows must fail closed if they lose the certificate or notarization.
if [ "${SIGN_MACOS:-false}" = true ] && [ -z "${APPLE_TEAM_ID:-}" ]; then
  echo '::error::APPLE_TEAM_ID is required to verify a trusted Mac build'
  exit 1
fi

verify_developer_id() {
  local code="$1" info="$2"
  if ! printf '%s\n' "$info" | grep -q '^Authority=Developer ID Application:'; then
    echo "::error::$code does not carry a Developer ID Application signature"
    exit 1
  fi
  if ! printf '%s\n' "$info" | grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID"; then
    echo "::error::$code TeamIdentifier does not match $APPLE_TEAM_ID"
    exit 1
  fi
  if ! printf '%s\n' "$info" | grep -q 'flags=.*(.*runtime.*)'; then
    echo "::error::$code is missing the hardened runtime"
    exit 1
  fi
  if ! printf '%s\n' "$info" | grep -q '^Timestamp=.'; then
    echo "::error::$code is missing a secure timestamp"
    exit 1
  fi
}

found=0
while IFS= read -r app; do
  found=$((found + 1))
  echo "checking $app"

  # 1. Ask macOS whether the seal is valid. Capture the output FIRST, then test the
  #    exit code — under `set -e` a failing command inside $(...) would abort the
  #    script before any ::error:: line ran, swallowing codesign's own explanation.
  if ! verify_out=$("$CODESIGN" --verify --deep --strict --verbose=2 "$app" 2>&1); then
    echo "::error::$app failed codesign --verify: ${verify_out:-<no output>}"
    exit 1
  fi

  # 2. Signing identifier must match what the bundle says it is.
  if ! details=$("$CODESIGN" -d --verbose=2 "$app" 2>&1); then
    echo "::error::codesign -d failed on $app: ${details:-<no output>}"
    exit 1
  fi
  ident=$(printf '%s\n' "$details" | sed -n 's/^Identifier=//p' | head -n1)
  if ! expected=$("$PLISTBUDDY" -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist" 2>&1); then
    echo "::error::could not read CFBundleIdentifier from $app/Contents/Info.plist: $expected"
    exit 1
  fi
  if [ -z "$ident" ] || [ "$ident" != "$expected" ]; then
    echo "::error::$app signing identifier is '${ident:-<none>}', expected '$expected' (Info.plist)"
    exit 1
  fi
  echo "  ok: $ident, $(printf '%s\n' "$details" | sed -n 's/^Signature=//p' | head -n1 | sed 's/^$/certificate/') signature"

  if [ "${SIGN_MACOS:-false}" = true ]; then
    verify_developer_id "$app" "$details"
    if ! ticket_out=$("$XCRUN" stapler validate "$app" 2>&1); then
      echo "::error::$app failed notarization ticket validation: $ticket_out"
      exit 1
    fi
    if ! gatekeeper_out=$("$SPCTL" --assess --verbose=2 --type execute "$app" 2>&1); then
      echo "::error::$app failed Gatekeeper assessment: $gatekeeper_out"
      exit 1
    fi
    echo '  ok: Developer ID and notarization verified'
  fi

  # The converter is in Resources/, where --deep does not look, and Apple silicon refuses unsigned code.
  conv="$app/Contents/Resources/office/converter"
  if [ -d "$app/Contents/Resources/office" ]; then
    if [ ! -f "$conv/x2t" ]; then
      echo "::error::$app carries Office but no converter/x2t"
      exit 1
    fi
    n=0
    for code in "$conv/x2t" "$conv"/*.dylib; do
      [ -e "$code" ] || continue
      if ! code_out=$("$CODESIGN" --verify --strict --verbose=2 "$code" 2>&1); then
        echo "::error::$code failed codesign --verify: ${code_out:-<no output>}"
        exit 1
      fi
      if [ "${SIGN_MACOS:-false}" = true ]; then
        if ! code_details=$("$CODESIGN" -d --verbose=2 "$code" 2>&1); then
          echo "::error::could not inspect $code: $code_details"
          exit 1
        fi
        verify_developer_id "$code" "$code_details"
      fi
      n=$((n + 1))
    done
    echo "  ok: Office converter signed (x2t and $((n - 1)) dylib(s))"
  fi
done < <(find "$RELEASE_DIR" -maxdepth 2 -name '*.app' -type d)

if [ "$found" -eq 0 ]; then
  echo "::error::no .app bundle found under $RELEASE_DIR/ - did the mac build run?"
  exit 1
fi
echo "$found macOS bundle(s) signed and sealed"
