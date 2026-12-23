// Vite turns an imported picture into its URL.
declare module '*.webp' {
  const src: string;
  export default src;
}
// The buddy drawings, read as text for data: URLs.
declare module '*.svg?raw' {
  const src: string;
  export default src;
}
