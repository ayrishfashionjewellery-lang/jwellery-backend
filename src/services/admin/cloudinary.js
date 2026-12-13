import { randomUUID } from 'node:crypto';

import { ApiError } from '../../utils/ApiError.js';

export const mediaUploadLimit = 3 * 1024 * 1024;
const deliveryOrigin = 'https://res.cloudinary.com';

const formats = {
  'image/jpeg': ['jpg', (buffer) => buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))],
  'image/png': [
    'png',
    (buffer) => buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  ],
  'image/webp': [
    'webp',
    (buffer) =>
      buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP',
  ],
};

export function validateUpload(contentType, bytes) {
  const format = Object.hasOwn(formats, contentType) ? formats[contentType] : null;
  if (!format) throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use JPEG, PNG or WebP');
  if (!Buffer.isBuffer(bytes) || !bytes.length || !format[1](bytes)) {
    throw new ApiError(400, 'INVALID_IMAGE', 'Image bytes must match the request media type');
  }
  if (bytes.length > mediaUploadLimit) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Images are limited to 3 MiB');
  }
  return format[0];
}

export function cloudinaryReady(config, origins) {
  return Boolean(
    config?.enabled &&
    config.cloudName &&
    config.apiKey &&
    config.apiSecret &&
    origins.includes(deliveryOrigin),
  );
}

export async function uploadCloudinaryImage(config, contentType, bytes, format) {
  const publicId = 'ayra-adm02/' + randomUUID();
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: contentType }), 'image.' + format);
  form.set('public_id', publicId);
  form.set('overwrite', 'false');
  form.set('allowed_formats', format);
  const upstreamError = () => new ApiError(502, 'MEDIA_PROVIDER_ERROR', 'Cloudinary upload failed');

  let asset;
  try {
    const response = await fetch(
      'https://api.cloudinary.com/v1_1/' + config.cloudName + '/image/upload',
      {
        method: 'POST',
        headers: {
          Authorization:
            'Basic ' + Buffer.from(config.apiKey + ':' + config.apiSecret).toString('base64'),
        },
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw upstreamError();
    asset = await response.json();
  } catch {
    throw upstreamError();
  }

  const expected =
    deliveryOrigin +
    '/' +
    config.cloudName +
    '/image/upload/v' +
    asset?.version +
    '/' +
    publicId +
    '.' +
    format;
  if (
    asset?.public_id !== publicId ||
    asset?.resource_type !== 'image' ||
    asset?.type !== 'upload' ||
    asset?.format !== format ||
    !Number.isSafeInteger(asset?.version) ||
    asset?.secure_url !== expected
  )
    throw upstreamError();
  return expected;
}
