import Testing

/// Smoke test for the LiveTranscribeTranslateTests target.
///
/// Task 1 only proves that the test target compiles and executes.
/// Display-mode assertions (Task 2) are intentionally out of scope here.
@Suite struct DisplayModeTests {
    @Test func testTargetCompilesAndRuns() {
        #expect(true)
    }
}
