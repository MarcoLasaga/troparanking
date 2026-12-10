import { z } from 'zod';

export const displayNameSchema = z.string().trim().min(1, 'Enter a name').max(40, 'Keep it under 40 characters');
export const boardNameSchema = z.string().trim().min(1, 'Give the board a name').max(80, 'Keep it under 80 characters');
export const titleSchema = z.string().trim().min(1, 'The title cannot be empty').max(140, 'Keep it under 140 characters');
export const subtitleSchema = z.string().trim().max(280, 'Keep it under 280 characters');
export const friendNameSchema = z.string().trim().min(1, 'Enter a name').max(60, 'Keep it under 60 characters');
export const friendDescriptionSchema = z.string().trim().max(280, 'Keep it under 280 characters');
export const tierSchema = z.object({
  name: z.string().trim().min(1, 'Enter a letter or short name').max(12, 'Keep it under 12 characters'),
  label: z.string().trim().max(40, 'Keep it under 40 characters'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Pick a valid colour'),
});
export const emailSchema = z.string().trim().email('Enter a valid email address');

export function firstError(result: { success: boolean; error?: z.ZodError }): string | null {
  if (result.success) return null;
  return result.error?.issues[0]?.message ?? 'Invalid value';
}
