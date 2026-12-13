import { raw } from 'express';

import { apiRateLimiter } from '../../middlewares/rateLimiter.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { adminReadStorage } from '../../services/admin/readStorage.js';
import { mediaUploadLimit } from '../../services/admin/cloudinary.js';
import {
  editProductMedia,
  getProductMedia,
  listProductMedia,
  uploadProductMedia,
} from '../../services/admin/media.js';
import {
  mediaId,
  mediaListQuery,
  mediaMetadata,
  mediaUploadQuery,
} from '../../validation/adminMedia.js';
import { pathFields, readInput, writeInput } from '../../validation/catalogue.js';

export function mountAdminMedia(router, { config, origins, mutating, list, respond }) {
  const productId = pathFields.id;
  const gallery = '/media/products/:productId';
  const image = gallery + '/images/:imageId';
  const imageParams = { productId, imageId: mediaId };
  const throttle = apiRateLimiter({ windowMs: 60000, max: 12, id: 'admin-media-uploads' });
  const binary = raw({
    type: ['image/jpeg', 'image/png', 'image/webp'],
    limit: mediaUploadLimit,
    inflate: false,
  });
  const upload = ({ params, query }, req) =>
    uploadProductMedia({
      productId: params.productId,
      id: params.imageId,
      input: query,
      origins,
      cloudinary: config.cloudinary,
      contentType: req.is(['image/jpeg', 'image/png', 'image/webp']),
      bytes: req.body,
    });

  router.get(
    '/media',
    validateRequest(readInput({}, mediaListQuery)),
    adminReadStorage.products,
    list(({ query }) => listProductMedia(query, origins)),
  );
  router.get(
    gallery,
    validateRequest(readInput({ productId })),
    adminReadStorage.products,
    respond('media', ({ params }) => getProductMedia(params.productId, origins)),
  );
  router.post(
    gallery + '/images',
    mutating,
    throttle,
    validateRequest(readInput({ productId }, mediaUploadQuery)),
    binary,
    respond('media', upload, 201),
  );
  router.put(
    image,
    mutating,
    throttle,
    validateRequest(readInput(imageParams, mediaUploadQuery)),
    binary,
    respond('media', upload),
  );
  router.patch(
    image,
    mutating,
    validateRequest(writeInput(imageParams, mediaMetadata)),
    respond('media', ({ params, body }) =>
      editProductMedia(params.productId, params.imageId, body, origins),
    ),
  );
  router.delete(
    image,
    mutating,
    validateRequest(readInput(imageParams)),
    respond('media', ({ params }) =>
      editProductMedia(params.productId, params.imageId, null, origins),
    ),
  );
}
