// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// A 403 is the user's permissions, not a fault. Headlamp's request errors carry
// the HTTP status on the error itself.
export function isForbidden(error: unknown): boolean {
  return (error as { status?: number } | null | undefined)?.status === 403;
}
