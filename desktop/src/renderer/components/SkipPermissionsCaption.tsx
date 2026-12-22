// The one sentence under a Skip permissions toggle.
//
// Caption under every Skip permissions toggle, shared by all forms that start a chat. Not
// <FieldError>: its role="alert" would interrupt screen readers on every flip. Outside
// components/ui/ because it is one app sentence, not a primitive. No red body text.
export function SkipPermissionsCaption() {
  return (
    <p className="text-3xs text-fg-muted m-0">
      Your assistant will execute tools without asking for approval.
    </p>
  );
}
