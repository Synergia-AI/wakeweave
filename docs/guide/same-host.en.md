<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Shared-host setup

[中文](same-host.md)

The bridge and its built-in console work independently. Keep the [console](console.en.md) on its configured address.

To [connect your own memory service](connect-memory.en.md), use a loopback address only when both native processes share the network namespace. In Docker, localhost refers to the app container. Join the service network and use its DNS name and internal port. Verify the connection on Status after restarting.
