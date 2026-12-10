import { supabase, IMAGE_BUCKET } from './supabase';
import { env } from './env';
import { AppError, toAppError } from './errors';

export const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const MAX_EDGE = 900;

export interface PreparedImage {
  blob: Blob;
  ext: 'webp' | 'jpg' | 'png';
}

export function validateImage(file: File): string | null {
  const okType = ALLOWED_TYPES.includes(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name);
  if (!okType) return 'Use a JPG, PNG or WEBP image.';
  if (file.size > MAX_SOURCE_BYTES) return 'Images must be under 15 MB.';
  if (file.size === 0) return 'That file is empty.';
  return null;
}

/** Resizes to a sensible maximum and re-encodes (WEBP when the browser supports it). */
export async function prepareImage(file: File): Promise<PreparedImage> {
  const problem = validateImage(file);
  if (problem) throw new AppError('invalid', problem);

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new AppError('invalid', 'That image could not be read. Try a different file.');
  }
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new AppError('unknown', 'Your browser could not process the image.');
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();

  const toBlob = (type: string, q?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, q));
  let blob = await toBlob('image/webp', 0.86);
  if (blob && blob.type === 'image/webp') return { blob, ext: 'webp' };
  blob = await toBlob('image/jpeg', 0.88);
  if (blob && blob.type === 'image/jpeg') return { blob, ext: 'jpg' };
  blob = await toBlob('image/png');
  if (!blob) throw new AppError('unknown', 'Your browser could not process the image.');
  return { blob, ext: 'png' };
}

export function newImagePath(boardId: string, ext: string): string {
  return `${boardId}/${crypto.randomUUID()}.${ext}`;
}

/** Uploads with real byte-level progress (supabase-js does not expose upload progress). */
export async function uploadImage(
  path: string, blob: Blob, onProgress?: (fraction: number) => void,
): Promise<void> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new AppError('permission', 'You are not signed in.');

  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${env.VITE_SUPABASE_URL}/storage/v1/object/${IMAGE_BUCKET}/${path}`);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('apikey', env.VITE_SUPABASE_ANON_KEY);
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve();
      } else if (xhr.status === 401 || xhr.status === 403) {
        reject(new AppError('permission', 'You do not have permission to upload images to this board.'));
      } else {
        reject(new AppError('unknown', `Upload failed (${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new AppError('network', 'Network problem while uploading.'));
    xhr.ontimeout = () => reject(new AppError('network', 'The upload timed out.'));
    xhr.timeout = 60000;
    const form = new FormData();
    form.append('cacheControl', '3600');
    form.append('', blob);
    xhr.send(form);
  });
}

export async function removeImages(paths: string[]): Promise<void> {
  const list = paths.filter(Boolean);
  if (!list.length) return;
  const { error } = await supabase.storage.from(IMAGE_BUCKET).remove(list);
  if (error) throw toAppError(error);
}

export async function copyImage(from: string, to: string): Promise<void> {
  const { error } = await supabase.storage.from(IMAGE_BUCKET).copy(from, to);
  if (error) throw toAppError(error);
}

export async function signPaths(paths: string[], seconds = 3600): Promise<Record<string, string>> {
  const unique = Array.from(new Set(paths));
  if (!unique.length) return {};
  const { data, error } = await supabase.storage.from(IMAGE_BUCKET).createSignedUrls(unique, seconds);
  if (error) throw toAppError(error);
  const out: Record<string, string> = {};
  for (const item of data ?? []) {
    if (item.path && item.signedUrl) out[item.path] = item.signedUrl;
  }
  return out;
}
