// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

//go:build js && wasm

package main

import (
	"context"
	"fmt"
	"syscall/js"
	"time"

	"github.com/dsx-ai-factory/workload-map/karta-wasm/core"
)

// attributePodsTimeout bounds one attribution, so a costly selector ends in an
// error envelope instead of a frozen tab.
const attributePodsTimeout = 30 * time.Second

// recoverable turns a panic in an export into an error envelope. An uncaught
// panic out of a js.Func ends the Go runtime, so every later call would fail.
func recoverable(export func(js.Value, []js.Value) any) func(js.Value, []js.Value) any {
	return func(this js.Value, arguments []js.Value) (result any) {
		defer func() {
			if recovered := recover(); recovered != nil {
				result = encodeEnvelope(nil, fmt.Errorf("panic: %v", recovered))
			}
		}()
		return export(this, arguments)
	}
}

func jsBuildTree(_ js.Value, arguments []js.Value) any {
	if len(arguments) != 2 {
		return encodeEnvelope(nil, fmt.Errorf("buildTree: expected 2 arguments, got %d", len(arguments)))
	}
	definitionJSON := arguments[0].String()
	workloadJSON := arguments[1].String()
	workloadTree, err := core.BuildTree(context.Background(), definitionJSON, workloadJSON)
	return encodeEnvelope(workloadTree, err)
}

func jsAttributePods(_ js.Value, arguments []js.Value) any {
	if len(arguments) != 3 {
		return encodeEnvelope(nil, fmt.Errorf("attributePods: expected 3 arguments, got %d", len(arguments)))
	}
	definitionJSON := arguments[0].String()
	treeJSON := arguments[1].String()
	podsJSON := arguments[2].String()
	ctx, cancel := context.WithTimeout(context.Background(), attributePodsTimeout)
	defer cancel()
	attribution, err := core.AttributePods(ctx, definitionJSON, treeJSON, podsJSON)
	return encodeEnvelope(attribution, err)
}

func jsListCatalog(js.Value, []js.Value) any {
	return encodeEnvelope(core.ListCatalog(), nil)
}
