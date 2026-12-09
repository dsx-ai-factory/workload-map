// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { describe, expect, it } from 'vitest';
import { reviewState } from './accessReview';

describe('reviewState', () => {
  it('is allowed when the review allows', () => {
    expect(reviewState({ status: { allowed: true } })).toBe('allowed');
  });

  it('is denied when the review does not allow', () => {
    expect(reviewState({ status: { allowed: false } })).toBe('denied');
    expect(reviewState({ status: { allowed: false, denied: true } })).toBe('denied');
  });

  // An authorizer that timed out says not allowed, with an evaluation error.
  it('is failed when the authorizer could not decide', () => {
    expect(reviewState({ status: { allowed: false, evaluationError: 'timeout' } })).toBe('failed');
  });

  it('is denied when the authorizer denied despite an evaluation error', () => {
    expect(
      reviewState({ status: { allowed: false, denied: true, evaluationError: 'webhook' } })
    ).toBe('denied');
  });

  it.each([[undefined], [null], [{}], [{ status: {} }], [{ status: { allowed: 'yes' } }]])(
    'is failed for a review without a verdict: %j',
    review => {
      expect(reviewState(review as never)).toBe('failed');
    }
  );
});
