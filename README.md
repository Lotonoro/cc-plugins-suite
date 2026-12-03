# cc-plugins-suite

A Claude Code marketplace of mods, registered as `lotonoro-cc-plugins-suite`.

| Mod | What it does |
| --- | --- |
| [`cachier`](mods/cachier/README.md) | Ca-ching! Let’s see if keeping your cache warm knocks a few tokens off the bill. |
| [`auditor`](mods/auditor/README.md) | Supreme judge, billing at Haiku rates. Live reviews for your orchestrator. |
| [`human-plugin`](mods/human-plugin/README.md) | Congrats human, you are now a claude code plugin. It changes how you interact with Claude agents. |
| [`simulators`](mods/simulators/README.md) | iOS simulators and Android emulators for every session on a Mac, through one queue that takes turns and cleans up after them. |

## Install

From a Claude Code terminal session:

```
/plugin marketplace add Lotonoro/cc-plugins-suite
/plugin install cachier@lotonoro-cc-plugins-suite
/plugin install auditor@lotonoro-cc-plugins-suite
/plugin install human-plugin@lotonoro-cc-plugins-suite
/plugin install simulators@lotonoro-cc-plugins-suite
```

From a local clone, add the folder as a marketplace, then install by name:

```
claude plugin marketplace add <path-to-clone>
claude plugin install cachier@lotonoro-cc-plugins-suite
```

A mod's folder is read in place when the marketplace is a folder, so an edit is picked up by `/reload-plugins`.

## Develop

Each mod lives under `mods/<name>/`; the simulators mod ships skills and a broker, not a hooks module. From the repository root:

```
claude plugin validate .                     # checks the marketplace manifest and each mod's hooks.json
                                             # and does not typecheck
claude plugin validate --strict mods/<name>  # typechecks the mod's hooks and tests; exits 1 on a type error
                                             # against the typings of the engine running it
claude plugin test mods/<name>
claude --plugin-dir mods/<name>              # run one mod from its folder
```

`tsc -p mods/<name>` reads `.claude-plugin/types/`, which every load of the mod rewrites with that engine's typings and which a fresh clone or worktree lacks until a session loads the mod, and `validate` does not read it.

Versions follow semver. Every mod is at 0.0.1.
