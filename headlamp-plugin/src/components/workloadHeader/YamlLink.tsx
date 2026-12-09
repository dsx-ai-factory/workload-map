// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { Activity } from '@kinvolk/headlamp-plugin/lib';
import { EditorDialog } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import Box from '@mui/material/Box';
import Link from '@mui/material/Link';

export interface YamlLinkProps {
  // The resource instance, with the cluster it was read from.
  item: KubeObject;
}

// Opens the YAML of the workload read-only, full size like Headlamp's edit view,
// as a text link that reads like the others on the meta line.
export function YamlLink({ item }: YamlLinkProps) {
  const activityId = `yaml-${item.metadata.uid}`;

  const open = () =>
    Activity.launch({
      id: activityId,
      title: item.metadata.name,
      cluster: item.cluster,
      icon: <Icon icon="mdi:eye" />,
      location: 'full',
      content: (
        // The editor always offers Upload File/URL, which has no use on a view that
        // cannot save. It is the only primary contained button of a read-only editor:
        // Close is a secondary one. The full height lets the editor fill the view: on
        // a phone it would otherwise collapse to a few lines.
        <Box sx={{ height: '100%', '& .MuiButton-containedPrimary': { display: 'none' } }}>
          <EditorDialog
            noDialog
            item={item.jsonData}
            open
            allowToHideManagedFields
            onClose={() => Activity.close(activityId)}
            onSave={null}
          />
        </Box>
      ),
    });

  return (
    <Link component="button" type="button" variant="body2" onClick={open}>
      YAML
    </Link>
  );
}
