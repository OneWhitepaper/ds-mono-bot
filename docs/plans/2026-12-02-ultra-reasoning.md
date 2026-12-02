# Ultra reasoning compatibility

MoMo preserves reasoning levels actually declared by the provider, without deriving
Ultra support from a GPT model name or renaming ordinary Max levels.

- ChatGPT discovery accepts an explicit `ultra` capability. DSH alpha.3 supports it
  through the documented `reasoningEfforts: { max: 'ultra' }` mapping. Bot and Agent
  interfaces display Ultra while saving the canonical `max` selection; DSH sends
  the configured `ultra` request value.
- Display aliases are read through public settings and configurable-provider APIs.
  They never modify the adapter metadata or require access to DSH installation
  internals. The configuration editor preserves the effective model's mapping,
  including inherited fields and per-model overrides.
- Distinct Max and Ultra cannot share alpha.3's single Max slot. Discovery and
  configuration reject that conflict before replacing model capabilities; the
  desktop bridge reports a fixed explanation without forwarding remote diagnostics.
  A future DSH schema that explicitly exposes both keys preserves both.
- Ordinary provider discovery only exposes the metadata DSH publishes. MoMo retains
  reasoning mappings when that public result includes them; it does not make a
  second authenticated request or infer support from an absent capability field.

This mapping describes the provider's reasoning request value. It does not imply
Codex-specific orchestration or automatic delegation behavior.

Validation uses isolated mock providers and public DSH services. It checks actual
outbound `reasoning.effort`, display labels, saved values, conflicts, and capability
refreshes without using personal DSH data or real model credentials.
