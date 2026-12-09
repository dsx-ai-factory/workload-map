// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

import { Icon } from '@iconify/react';
import { Activity } from '@kinvolk/headlamp-plugin/lib';
import { EditorDialog } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import type { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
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
        <EditorDialog
          noDialog
          item={item.jsonData}
          open
          allowToHideManagedFields
          onClose={() => Activity.close(activityId)}
          onSave={null}
        />
      ),
    });

  return (
    <Link component="button" type="button" variant="body2" onClick={open}>
      YAML
    </Link>
  );
}
