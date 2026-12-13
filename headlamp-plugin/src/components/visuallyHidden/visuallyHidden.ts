// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import type { CSSProperties } from 'react';

// Text that only a screen reader gets. A plain object, so it serves as a
// style prop and as an sx prop alike. The sizes are strings because sx reads
// a number from 0 to 1 as a percentage, where a style prop reads it as pixels.
export const visuallyHidden: CSSProperties = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
};
