import { MAX_IMAGE_BYTES } from './chat-uploads.mjs';

export function validateChatImages(images) {
  if (images === undefined) return [];
  if (!Array.isArray(images)) throw new Error('Pictures must be supplied as a list.');
  return images.map(image => {
    if (typeof image?.url !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image.url)) {
      throw new Error('Pictures must be attached PNG, JPEG or WebP files.');
    }
    if (Buffer.byteLength(image.url.split(',')[1], 'base64') > MAX_IMAGE_BYTES) {
      throw new Error('Choose pictures smaller than 6 MB.');
    }
    return { url: image.url, name: String(image.name ?? 'Picture').slice(0, 256) };
  });
}
