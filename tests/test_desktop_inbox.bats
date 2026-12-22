#!/usr/bin/env bats

@test "desktop inbox hooks and isolated queue clients" {
  [ "$(uname -s)" = Darwin ] || skip "macOS desktop delivery"
  run node --test "$BATS_TEST_DIRNAME/desktop_inbox.test.mjs" "$BATS_TEST_DIRNAME/desktop_global.test.mjs"
  [ "$status" -eq 0 ]
}
