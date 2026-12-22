// Vite's ?inline gives a data: address (ChatImage only draws non-website pictures directly).
declare module '*.mp4?inline' {
  const src: string;
  export default src;
}
declare module '*.png?inline' {
  const src: string;
  export default src;
}
declare module '*.wav?inline' {
  const src: string;
  export default src;
}
