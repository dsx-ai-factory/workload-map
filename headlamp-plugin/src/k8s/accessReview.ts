// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

// A denial is an answer and can be kept; a failed check says nothing about the permission.
export type CheckState = 'allowed' | 'denied' | 'failed';

interface ReviewLike {
  status?: { allowed?: unknown; denied?: boolean; evaluationError?: unknown };
}

export function reviewState(review: ReviewLike | null | undefined): CheckState {
  const status = review?.status;
  if (typeof status?.allowed !== 'boolean') {
    return 'failed';
  }
  if (status.allowed) {
    return 'allowed';
  }
  // An authorizer that could not decide also says not allowed, with an evaluation error.
  return status.evaluationError && status.denied !== true ? 'failed' : 'denied';
}
