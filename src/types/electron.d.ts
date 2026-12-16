export {};

declare global {
  interface Window {
    mangaReader?: {
      captureWebview(webContentsId: number): Promise<string>;
    };
  }
}
