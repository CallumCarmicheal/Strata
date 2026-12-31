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
/** What the model reads where a picture stood that its server refused. */
export const PICTURE_LEFT_OUT = '\n[A picture stood here. The model server refused it, so you cannot see it. If the answer needs it, say so.]\n';
/** What the person reads then. */
export const PICTURES_REFUSED = 'The model server refused one or more pictures of this chat, so this answer was written without them.';
/** What to leave out of a refused request first: a server can take only so many pictures, or cannot read one of them. */
export const olderHalf = pictures => pictures.slice(0, Math.ceil(pictures.length / 2));
