# Claude official marketplace fixtures

`marketplace.json` is the complete upstream manifest from [`b8331dd69ab3e132bbf8cd6e89b5d8c1747e21b1`](https://github.com/anthropics/claude-plugins-official/blob/b8331dd69ab3e132bbf8cd6e89b5d8c1747e21b1/.claude-plugin/marketplace.json). It contains 315 plugin entries. Its Git blob ID is `8c1bdbe5c7f18c7df396833b3e73179406f799f2`.

`xcode.json` contains the complete Xcode entry from the [official manifest at `0fbfda5a91f4adc311daca25acc99132f40f0b6e`](https://github.com/anthropics/claude-plugins-official/blob/0fbfda5a91f4adc311daca25acc99132f40f0b6e/.claude-plugin/marketplace.json). The entry uses a `command` source. Abu rejects marketplaces containing this source, which prevents adding the official market at that revision from a folder or a Git address.

The upstream Apache 2.0 license is included in `LICENSE`.
