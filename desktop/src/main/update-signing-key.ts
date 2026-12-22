// The PUBLIC update-signing key (ed25519, SPKI PEM). Each release ships a signed manifest of its files'
// fingerprints, verified against this before anything runs. The private key is kept outside the repo.
// Rotating: replace this, ship a release, then update the CI secret.
export const UPDATE_SIGNING_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAlErOYGRTiuNRoMZMdtVQsdWiGMcv2RTTUwtVLdwCL5I=
-----END PUBLIC KEY-----
`;
