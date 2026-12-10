import { toPng } from 'html-to-image';

/** Elements marked data-export-hide are left out of exported images. */
export async function exportNodeAsPng(node: HTMLElement, filename: string, background: string): Promise<void> {
  if ('fonts' in document) await document.fonts.ready;
  const dataUrl = await toPng(node, {
    pixelRatio: 2,
    backgroundColor: background,
    cacheBust: false,
    filter: (el) => !(el instanceof HTMLElement && el.dataset.exportHide !== undefined),
  });
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() + '.png';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
