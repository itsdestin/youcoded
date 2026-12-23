// Vite turns an imported .png into its URL.
declare module '*.png' {
  const src: string;
  export default src;
}
