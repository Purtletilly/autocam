# Follow-ups found during the rebuild

Verifier (src/verify), reported by the W2 engineer:
- S3 message can print an impossible percentage ("not cut through along 1997% of its length").
- A part placed inside another part's cutout is reported as S13 "Parts overlap" (it is legal nesting).
- Two parts about one bit diameter apart: the second outline gets an S8 direction error where it cuts nothing
  (no gouge).
Performance:
- The UI regenerates the nested sheet for every tool (tool-menu fit hints) on each change: 0.1-0.9 s per tool.
