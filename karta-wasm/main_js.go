// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 NVIDIA Corporation

//go:build js && wasm

package main

import (
	"syscall/js"
)

func main() {
	registerKartaAPI()

	select {}
}

func registerKartaAPI() {
	kartaAPI := js.Global().Get("Object").New()
	kartaAPI.Set("buildTree", js.FuncOf(recoverable(jsBuildTree)))
	kartaAPI.Set("attributePods", js.FuncOf(recoverable(jsAttributePods)))
	kartaAPI.Set("listCatalog", js.FuncOf(recoverable(jsListCatalog)))
	js.Global().Set("karta", kartaAPI)
}
