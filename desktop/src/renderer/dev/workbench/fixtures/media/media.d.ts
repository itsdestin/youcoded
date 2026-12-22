// Vite's ?inline gives a picture as a data: address (card #267 mockups: ChatImage only draws non-website pictures directly).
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
