import { z } from 'zod';

import { adminPageInput, mediaImage, publicIdInput } from './catalogue.js';

const alt = mediaImage.shape.alt;
const role = mediaImage.shape.role;

export const mediaId = z.string().regex(/^[a-f0-9]{64}$/);
export const mediaListQuery = adminPageInput.shape.query.extend({
  productId: publicIdInput.optional(),
  role,
});
export const mediaUploadQuery = z.strictObject({ alt, role });
export const mediaMetadata = mediaUploadQuery
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Supply an alt or role update');
