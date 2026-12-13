import { createHash } from 'node:crypto';

import { Product } from '../../models/Product.js';
import { ApiError } from '../../utils/ApiError.js';
import {
  catalogueConflict,
  paginationMeta,
  imageReferences,
  pagedRows,
  QUERY_MS,
  requireRecord,
} from '../catalogue/shared.js';
import { checkImages } from '../catalogue/writeRules.js';
import { catalogueTransaction } from '../catalogue/writeStorage.js';
import { cloudinaryReady, uploadCloudinaryImage, validateUpload } from './cloudinary.js';

const imageId = (url) => createHash('sha256').update(url).digest('hex');

function group(product, origins, role) {
  const images = imageReferences(product.images, origins)
    .filter((image) => !role || image.role === role)
    .map((image) => ({ id: imageId(image.url), ...image }));
  return {
    productId: product.publicId,
    productName: product.name,
    productStatus: product.status,
    images,
  };
}

export async function listProductMedia(query, origins) {
  if (!origins.length) return { data: { items: [] }, meta: paginationMeta(query, 0) };
  const authorities = origins.map((origin) => {
    const { host, port } = new URL(origin);
    const literal = RegExp.escape(host);
    return port ? literal : literal + '(?::443)?';
  });
  const mediaUrl =
    '(?i:^https://(?:' + authorities.join('|') + '))(?=/|$)' + String.raw`[^?#\\\s\p{Cc}]*$`;
  const image = { url: { $regex: mediaUrl } };
  if (query.role) image.role = query.role === 'other' ? { $in: ['other', null] } : query.role;
  const match = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.productId ? { publicId: query.productId } : {}),
    images: { $elemMatch: image },
  };
  const { rows, meta } = await pagedRows(
    Product,
    [
      { $match: match },
      { $sort: { publicId: 1 } },
      { $project: { publicId: 1, name: 1, status: 1, images: 1 } },
    ],
    null,
    query,
  );
  return { data: { items: rows.map((row) => group(row, origins, query.role)) }, meta };
}

async function mediaProduct(productId, session) {
  return requireRecord(
    await Product.findOne({ publicId: productId })
      .session(session ?? null)
      .maxTimeMS(QUERY_MS),
    'Product not found',
  );
}

export async function getProductMedia(productId, origins) {
  return group(await mediaProduct(productId), origins);
}

function editableImages(product, id, adding = false) {
  if (product.status === 'archived') throw catalogueConflict('Archived products are read-only');
  const images = product.images.map(({ url, alt, role }) => ({ url, alt, role }));
  if (adding && images.length >= 24)
    throw catalogueConflict('This product has reached its image limit');
  const index = id ? images.findIndex(({ url }) => imageId(url) === id) : -1;
  if (id && index === -1) throw ApiError.notFound('Product image not found');
  if (id && images.some(({ url }, position) => position !== index && url === images[index].url)) {
    throw catalogueConflict(
      'Resolve duplicate image URLs in the product gallery before editing this image',
    );
  }
  return { images, index };
}

function ensurePrimary(images, index) {
  if (images[index]?.role !== 'primary') return;
  for (const [position, image] of images.entries()) {
    if (position !== index && image.role === 'primary') image.role = 'alternate';
  }
}

export async function editProductMedia(productId, id, input, origins) {
  return catalogueTransaction(async (session) => {
    const product = await mediaProduct(productId, session);
    const { images, index } = editableImages(product, id, !id);
    if (input === null) {
      images.splice(index, 1);
    } else if (id) {
      images[index] = { ...images[index], ...input };
      ensurePrimary(images, index);
    } else {
      images.push(input);
      ensurePrimary(images, images.length - 1);
    }
    checkImages(images, origins);
    if (product.status === 'active' && !images.some(({ role }) => role === 'primary')) {
      throw catalogueConflict(
        'Promote a different primary image before removing or demoting this image',
      );
    }
    product.images = images;
    await product.save({ session });
    return group(product, origins);
  });
}

export async function uploadProductMedia({
  productId,
  id,
  input,
  origins,
  cloudinary,
  contentType,
  bytes,
}) {
  const format = validateUpload(contentType, bytes);
  if (!cloudinaryReady(cloudinary, origins)) {
    throw ApiError.serviceUnavailable('Cloudinary uploads are unavailable');
  }
  // Check authorization and gallery constraints before any provider call. The edit repeats
  // the state checks in the MongoDB transaction and never calls the provider inside it.
  const product = await mediaProduct(productId);
  const { images, index } = editableImages(product, id, !id);
  if (
    product.status === 'active' &&
    images[index]?.role === 'primary' &&
    input.role &&
    input.role !== 'primary'
  ) {
    throw catalogueConflict(
      'Promote a different primary image before replacing this image with a non-primary role',
    );
  }
  const url = await uploadCloudinaryImage(cloudinary, contentType, bytes, format);
  return editProductMedia(productId, id, { ...input, url }, origins);
}
