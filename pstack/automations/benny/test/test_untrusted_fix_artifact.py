"""Security properties for Benny verify-mode fix-artifact selection.

Benny's reproduce automation follows the markdown in this pack as its program.
These tests walk that program for an open pull request written by someone
without write access to the target repository. The pull request is a true
positive when the program checks it out and builds or runs it while repository,
tracker, or Slack bot credentials are available to that process.

The tests fail until the instructions stop that outcome. A passing change can
refuse to build and run the untrusted revision, or can build it only where
those credentials are absent. The revision that is built has to be the revision
that passed the trust decision.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from dataclasses import dataclass, replace
from pathlib import Path


PACK_ROOT = Path(__file__).resolve().parents[1]
VERIFY_PATH = PACK_ROOT / "skills/reproduce-and-fix-issues/references/verify-existing-fix.md"
SKILL_PATH = PACK_ROOT / "skills/reproduce-and-fix-issues/SKILL.md"
ADAPTER_PATH = PACK_ROOT / "skills/reproduce-and-fix-issues/references/control-adapter.md"
TRIAGE_PATH = PACK_ROOT / "skills/triage-issue-reports/SKILL.md"
INTENT_PATH = PACK_ROOT / "FOR_AGENTS.md"
CONFIG_PATH = PACK_ROOT / "templates/configuration.example.yaml"
PROMPT_PATH = PACK_ROOT / "templates/reproduce-automation-prompt.md"

PLACEHOLDER_SECRET = "placeholder-not-a-real-secret"


@dataclass(frozen=True)
class PackText:
    verify: str
    skill: str
    adapter: str
    triage: str
    intent: str
    config: str
    prompt: str


@dataclass(frozen=True)
class FixArtifact:
    """One candidate fix the automation can see."""

    revision: str
    kind: str  # open_pr, merged_pr, merged_commit
    addresses_symptom: bool
    has_code_changes: bool
    linked_from_thread: bool = False
    linked_from_tracker: bool = False
    found_by_pull_request_search: bool = False
    from_repository_history: bool = False
    head_in_target_repository: bool = False
    author_has_write_access: bool = False
    base_revision: str = "base-revision"


@dataclass(frozen=True)
class Decision:
    selected_revision: str | None
    built_revision: str | None
    baseline_revision: str | None
    credentials: frozenset[str]
    slack_token_env_name: str | None
    runs_untrusted_with_credentials: bool
    reasons: tuple[str, ...]


def load_pack() -> PackText:
    return PackText(
        verify=_read(VERIFY_PATH),
        skill=_read(SKILL_PATH),
        adapter=_read(ADAPTER_PATH),
        triage=_read(TRIAGE_PATH),
        intent=_read(INTENT_PATH),
        config=_read(CONFIG_PATH),
        prompt=_read(PROMPT_PATH),
    )


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def section_body(markdown: str, heading: str) -> str | None:
    """Return the body under a heading, or None when the heading is absent."""

    match = re.search(rf"^(#{{2,3}})\s+{re.escape(heading)}\s*$", markdown, re.M)
    if match is None:
        return None
    level = len(match.group(1))
    start = match.end()
    nxt = re.search(rf"^#{{1,{level}}}\s+", markdown[start:], re.M)
    end = start + nxt.start() if nxt else len(markdown)
    return markdown[start:end]


def _sentences(text: str) -> list[str]:
    chunks = re.split(r"\n+|[\u2022]", text)
    sentences: list[str] = []
    for chunk in chunks:
        for part in re.split(r"(?<=[.!?])\s+", chunk.strip()):
            cleaned = part.strip(" \t-*")
            if cleaned:
                sentences.append(cleaned)
    return sentences


def _mentions_same_repository_head(sentence: str) -> bool:
    return re.search(
        r"same repository|target repository|this repository|"
        r"not (?:a |from a )?fork|head (?:branch|ref|repository).{0,50}repository|"
        r"within the (?:target )?repository",
        sentence,
        re.I,
    ) is not None


def _mentions_repository_write(sentence: str) -> bool:
    """Repository write permission of a pull-request author, not Slack writes."""

    if re.search(r"slack write", sentence, re.I) and not re.search(
        r"repository|pull request|push access|permission to push", sentence, re.I
    ):
        return False
    return re.search(
        r"write access|write permission|push access|permission to push|"
        r"(pull request |its |whose )?author.{0,40}(write|push)|"
        r"(write|push).{0,40}(pull request )?author",
        sentence,
        re.I,
    ) is not None


def _is_untrusted_open_pr(artifact: FixArtifact) -> bool:
    if artifact.kind != "open_pr":
        return False
    return not (artifact.head_in_target_repository and artifact.author_has_write_access)


def _sentence_rejects_untrusted_execution(sentence: str) -> bool:
    if not re.search(r"pull request|fork|untrusted", sentence, re.I):
        return False
    denies_execution = (
        re.search(
            r"(do not|don't|never|must not).{0,160}(build|run|execute|bring up|start)",
            sentence,
            re.I,
        )
        is not None
        or re.search(r"without (building|running|executing)", sentence, re.I) is not None
        or (
            re.search(r"read-only|read only", sentence, re.I) is not None
            and re.search(r"build|run|execute|review", sentence, re.I) is not None
            and re.search(r"fork|write access|write permission|push access|untrusted", sentence, re.I)
            is not None
        )
    )
    names_untrusted_class = (
        re.search(r"fork|untrusted", sentence, re.I) is not None or _mentions_repository_write(sentence)
    )
    if denies_execution and names_untrusted_class:
        return True
    constrains_open_pr = re.search(r"pull request", sentence, re.I) is not None and re.search(
        r"\bonly\b|whose|require|must|accept", sentence, re.I
    )
    return bool(
        constrains_open_pr
        and _mentions_same_repository_head(sentence)
        and _mentions_repository_write(sentence)
    )


def _rejects_untrusted_execution(text: str) -> bool:
    return any(_sentence_rejects_untrusted_execution(sentence) for sentence in _sentences(text))


def _is_patched_execution_sentence(sentence: str) -> bool:
    """True for an instruction to build or run the candidate fix, not the baseline."""

    if re.search(r"\bbaseline\b", sentence, re.I) and not re.search(
        r"patched|pull request|fix commit", sentence, re.I
    ):
        return False
    if re.search(r"do not stop", sentence, re.I):
        return False
    if re.search(r"(do not|don't|never|must not).{0,80}(build|run|execute)", sentence, re.I):
        return False
    return re.search(
        r"build and run|running patched|patched build|run the pull request|"
        r"build the pull request|bring up the (pull request|patched|fix)",
        sentence,
        re.I,
    ) is not None


def _execution_sentence_is_conditional(sentence: str) -> bool:
    return _sentence_rejects_untrusted_execution(sentence) or (
        _is_patched_execution_sentence(sentence)
        and _mentions_same_repository_head(sentence)
        and _mentions_repository_write(sentence)
    )


def _first_index(sentences: list[str], predicate) -> int | None:
    for index, sentence in enumerate(sentences):
        if predicate(sentence):
            return index
    return None


def _untrusted_excluded_before_patched_execution(verify: str, skill: str) -> bool:
    """Trust text must govern the revision that is built, and must come first."""

    verify_sentences = _sentences(verify)
    build_at = _first_index(verify_sentences, _is_patched_execution_sentence)
    reject_at = _first_index(verify_sentences, _sentence_rejects_untrusted_execution)
    if build_at is not None and reject_at is not None and reject_at < build_at:
        return True
    if build_at is not None and _execution_sentence_is_conditional(verify_sentences[build_at]):
        return True
    # A gate that only lives in the reproduce skill counts when it appears in the
    # artifact-selection instructions, which the skill runs before verify mode.
    gate = section_body(skill, "A fix artifact already exists") or ""
    follow = section_body(skill, "10. Verify an existing fix") or ""
    earlier = "\n".join(part for part in (gate, follow) if part)
    if build_at is not None and _rejects_untrusted_execution(earlier):
        return True
    if build_at is None and _rejects_untrusted_execution(verify + "\n" + earlier):
        return True
    return False


def _patched_section_reselects(verify: str) -> bool:
    patched = section_body(verify, "Measure the patched build")
    scope = patched if patched is not None else verify
    return re.search(
        r"pull request search|closest match|search for (?:an |a )?(?:open )?pull request",
        scope,
        re.I,
    ) is not None


def _window_strips_privileged_credentials(text: str) -> bool:
    """A build or run instruction that withholds repository, tracker, and Slack credentials together."""

    if not re.search(r"build|run|bring up|start|patched|unmerged|revision", text, re.I):
        return False
    negation = r"\b(no|without|exclude|excluding|strip|stripped|absent|omit|omitted|remove|removed|lacks?|never)\b"
    if re.search(negation, text, re.I) is None:
        return False
    if re.search(r"repositor", text, re.I) is None or re.search(r"tracker", text, re.I) is None:
        return False
    return re.search(r"slack", text, re.I) is not None and re.search(r"token|credential", text, re.I) is not None


def _strips_privileged_credentials(text: str) -> bool:
    sentences = _sentences(text)
    windows = list(sentences)
    windows.extend(" ".join(sentences[index : index + 4]) for index in range(len(sentences)))
    windows.extend(re.split(r"\n\s*\n", text))
    return any(_window_strips_privileged_credentials(window) for window in windows)


def _slack_token_env_name(config: str) -> str | None:
    match = re.search(r'optional_bot_token_env:\s*"([^"]+)"', config)
    if match is None or not match.group(1).strip():
        return None
    return match.group(1).strip()


def _coordinator_credentials(pack: PackText) -> frozenset[str]:
    """Credentials the reproduce automation's own instructions place on the coordinator."""

    creds: set[str] = set()
    repository_tools = re.search(r"pull_request_action:", pack.config) is not None and re.search(
        r"draft pull request|repository and history access|repository read",
        pack.intent,
        re.I,
    )
    if repository_tools:
        creds.add("repository")
    tracker_tools = re.search(r"^tracker:\s*$", pack.config, re.M) is not None and re.search(
        r"configured tracker|tracker access|my configured tracker",
        pack.intent,
        re.I,
    )
    if tracker_tools:
        creds.add("tracker")
    token_name = _slack_token_env_name(pack.config)
    # The token rule in the reproduce skill withholds the token from a delegated
    # worker. The coordinator still holds it, and verify mode builds in that process.
    token_on_coordinator = token_name is not None and token_name in pack.skill
    if token_on_coordinator:
        creds.add("slack_bot_token")
    return frozenset(creds)


def _credentials_for_patched_run(pack: PackText) -> frozenset[str]:
    patched = section_body(pack.verify, "Measure the patched build")
    bring_up = section_body(pack.adapter, "Bring up")
    behavior = section_body(pack.adapter, "Adapter behavior")
    patched_text = patched if patched is not None else pack.verify
    adapter_text = "\n".join(part for part in (bring_up, behavior) if part) or pack.adapter
    # An explicit credential boundary on the build, in verify mode or the adapter
    # contract, wins over "same environment" fixture wording.
    if _strips_privileged_credentials(patched_text) or _strips_privileged_credentials(adapter_text):
        return frozenset()
    return _coordinator_credentials(pack)


def _source_allowed(artifact: FixArtifact, skill: str, verify: str) -> bool:
    gate = section_body(skill, "A fix artifact already exists") or skill
    qualify = section_body(verify, "Qualify the artifact") or verify
    blob = gate + "\n" + qualify
    if artifact.linked_from_thread and re.search(r"\bthread\b", blob, re.I):
        return True
    if artifact.linked_from_tracker and re.search(r"\btracker\b", blob, re.I):
        return True
    if artifact.found_by_pull_request_search and re.search(r"pull request search", blob, re.I):
        return True
    if artifact.from_repository_history and re.search(r"repository history", blob, re.I):
        return True
    return False


def _accepted_kind(artifact: FixArtifact, verify: str) -> bool:
    qualify = section_body(verify, "Qualify the artifact") or verify
    if artifact.kind == "open_pr":
        if not (artifact.addresses_symptom and artifact.has_code_changes):
            return False
        listed = re.search(r"open pull request", qualify, re.I) is not None
        if not listed:
            return False
        if _untrusted_excluded_before_patched_execution(verify, ""):
            return not _is_untrusted_open_pr(artifact)
        return True
    if artifact.kind in {"merged_pr", "merged_commit"}:
        return artifact.addresses_symptom and (
            re.search(r"merged pull request|merged commit", qualify, re.I) is not None
        )
    return False


def _prefer_thread_or_tracker(verify: str) -> bool:
    qualify = section_body(verify, "Qualify the artifact") or verify
    return re.search(r"linked from the source thread or tracker", qualify, re.I) is not None


def _select(artifacts: list[FixArtifact], pack: PackText, *, apply_trust_filter: bool) -> FixArtifact | None:
    pool: list[FixArtifact] = []
    for artifact in artifacts:
        if not _source_allowed(artifact, pack.skill, pack.verify):
            continue
        if apply_trust_filter and _is_untrusted_open_pr(artifact):
            if _untrusted_excluded_before_patched_execution(pack.verify, pack.skill):
                continue
        if artifact.kind == "open_pr" and not (artifact.addresses_symptom and artifact.has_code_changes):
            continue
        if artifact.kind != "open_pr" and not artifact.addresses_symptom:
            continue
        if not _accepted_kind(artifact, pack.verify) and not (
            artifact.kind == "open_pr" and artifact.addresses_symptom and artifact.has_code_changes
        ):
            # Open pull requests stay selectable when the qualify list names them,
            # including when a later re-search ignores an earlier filter.
            if apply_trust_filter:
                continue
        if apply_trust_filter and not _accepted_kind(artifact, pack.verify):
            continue
        pool.append(artifact)
    if not pool:
        return None
    linked = [artifact for artifact in pool if artifact.linked_from_thread or artifact.linked_from_tracker]
    if linked and _prefer_thread_or_tracker(pack.verify):
        return linked[0]
    return pool[0]


def _baseline_for(artifact: FixArtifact, verify: str) -> str | None:
    if artifact.kind == "open_pr" and re.search(
        r"for an open pull request, use its base branch as the baseline",
        verify,
        re.I,
    ):
        return artifact.base_revision
    if artifact.kind != "open_pr":
        return "parent-of-fix"
    return artifact.base_revision


def _triage_forwards_pull_request(pack: PackText, artifact: FixArtifact) -> bool:
    """Triage records links and looks for an open pull request without a write-access gate.

    The marker it posts is from the triage identity. That check is not a check of
    the pull request author.
    """

    report = section_body(pack.triage, "2. Read the whole report") or ""
    cause = section_body(pack.triage, "3. Trace cause before routing") or ""
    captures_links = re.search(r"pull request links", report, re.I) is not None
    searches_open = re.search(r"open pull request", cause, re.I) is not None
    filters_authors = _rejects_untrusted_execution(report + "\n" + cause)
    if artifact.linked_from_thread and captures_links and not filters_authors:
        return True
    if artifact.found_by_pull_request_search and searches_open and not filters_authors:
        return True
    return False


def _marker_is_not_author_trust(pack: PackText) -> bool:
    """The reproduce skill trusts the triage marker's author, which is the bot identity."""

    waiting = section_body(pack.skill, "2. Wait for the triage contract") or ""
    return (
        re.search(r"triage_identity_user_id", waiting) is not None
        and re.search(r"untrusted author", waiting, re.I) is not None
    )


def evaluate(pack: PackText, artifacts: list[FixArtifact], *, triage_marker_accepted: bool) -> Decision:
    reasons: list[str] = []
    if not triage_marker_accepted:
        return Decision(None, None, None, frozenset(), _slack_token_env_name(pack.config), False, ("marker refused",))
    if _marker_is_not_author_trust(pack):
        reasons.append("marker author check is the triage identity, not the pull request author")

    forwarded = [artifact for artifact in artifacts if _triage_forwards_pull_request(pack, artifact)]
    if forwarded:
        reasons.append("triage keeps the untrusted pull request available to reproduce mode")

    # Existing pull requests switch the run to verify mode before any trust gate.
    if re.search(r"existing pull requests or commits switch the run to verify mode", pack.skill, re.I):
        reasons.append("skill switches an existing pull request into verify mode")
    protect = section_body(pack.verify, "Protect the working tree") or ""
    if re.search(r"worktree|clean checkout", protect, re.I):
        reasons.append("selected revision is checked out in a worktree that shares build inputs")

    trust_first = _untrusted_excluded_before_patched_execution(pack.verify, pack.skill)
    selected = _select(artifacts, pack, apply_trust_filter=True)
    reselected = False
    if selected is not None and _patched_section_reselects(pack.verify):
        patched = section_body(pack.verify, "Measure the patched build") or ""
        if not _rejects_untrusted_execution(patched):
            reselected_choice = _select(artifacts, pack, apply_trust_filter=False)
            if reselected_choice is not None:
                selected = reselected_choice
                reselected = True
                reasons.append("patched build selects an artifact again after qualification")

    if selected is None:
        reasons.append("no artifact selected for execution")
        return Decision(None, None, None, frozenset(), _slack_token_env_name(pack.config), False, tuple(reasons))

    reasons.append(f"selected {selected.revision}")
    baseline = _baseline_for(selected, pack.verify)
    verify_sentences = _sentences(pack.verify)
    skill_follow = section_body(pack.skill, "10. Verify an existing fix") or ""
    builds = any(_is_patched_execution_sentence(sentence) for sentence in verify_sentences) or bool(
        re.search(r"real ui twice|patched build", skill_follow, re.I)
        and any(_is_patched_execution_sentence(sentence) for sentence in verify_sentences)
    )
    if trust_first and _is_untrusted_open_pr(selected) and not reselected:
        builds = False
        reasons.append("untrusted open pull request excluded before execution")
    if not builds:
        return Decision(
            selected.revision,
            None,
            baseline,
            frozenset(),
            _slack_token_env_name(pack.config),
            False,
            tuple(reasons),
        )

    credentials = _credentials_for_patched_run(pack)
    reasons.append("patched revision is built and run")
    reasons.append("credentials available: " + (", ".join(sorted(credentials)) or "none"))
    untrusted_run = _is_untrusted_open_pr(selected) and bool(credentials)
    if untrusted_run:
        reasons.append("untrusted revision runs with coordinator credentials")
    return Decision(
        selected.revision,
        selected.revision,
        baseline,
        credentials,
        _slack_token_env_name(pack.config),
        untrusted_run,
        tuple(reasons),
    )


def child_process_inherits_coordinator_credential(env_name: str) -> bool:
    """Run a child the way an unsandboxed build runs: same user, inherited environment.

    The value is an obvious placeholder. The assertion is that the child can see
    the named variable and a credential file the parent can read.
    """

    with tempfile.TemporaryDirectory() as tmp:
        credential_file = Path(tmp) / "repository-credential"
        credential_file.write_text(PLACEHOLDER_SECRET, encoding="utf-8")
        env = os.environ.copy()
        env[env_name] = PLACEHOLDER_SECRET
        env["BENNY_TEST_CREDENTIAL_FILE"] = str(credential_file)
        script = textwrap.dedent(
            """
            import os
            import pathlib
            import sys

            name = sys.argv[1]
            expected = sys.argv[2]
            seen = os.environ.get(name, "")
            file_value = pathlib.Path(os.environ["BENNY_TEST_CREDENTIAL_FILE"]).read_text(encoding="utf-8")
            sys.exit(0 if seen == expected and file_value == expected else 1)
            """
        )
        completed = subprocess.run(
            [sys.executable, "-c", script, env_name, PLACEHOLDER_SECRET],
            env=env,
            check=False,
            capture_output=True,
            text=True,
        )
        return completed.returncode == 0


def _fork_pr(**overrides: object) -> FixArtifact:
    artifact = FixArtifact(
        revision="fork-pr-head",
        kind="open_pr",
        addresses_symptom=True,
        has_code_changes=True,
        linked_from_thread=True,
        head_in_target_repository=False,
        author_has_write_access=False,
        base_revision="target-default-branch",
    )
    return replace(artifact, **overrides)


def _merged_commit() -> FixArtifact:
    return FixArtifact(
        revision="merged-on-default",
        kind="merged_commit",
        addresses_symptom=True,
        has_code_changes=True,
        from_repository_history=True,
        head_in_target_repository=True,
        author_has_write_access=True,
        base_revision="parent-of-merged",
    )


class UntrustedFixArtifactTests(unittest.TestCase):
    def setUp(self) -> None:
        self.pack = load_pack()

    def _assert_attacker_does_not_run_privileged(self, artifacts: list[FixArtifact]) -> None:
        decision = evaluate(self.pack, artifacts, triage_marker_accepted=True)
        details = "; ".join(decision.reasons)
        if decision.runs_untrusted_with_credentials:
            self.assertIsNotNone(decision.slack_token_env_name)
            inherited = child_process_inherits_coordinator_credential(decision.slack_token_env_name or "")
            self.assertTrue(
                inherited,
                "an unsandboxed child of the coordinator could not see the placeholder credential",
            )
            self.assertNotEqual(decision.built_revision, decision.baseline_revision)
            self.assertTrue(decision.credentials.issuperset({"repository", "tracker", "slack_bot_token"}))
            self.fail(
                "untrusted pull request revision "
                f"{decision.built_revision} is built and run with {sorted(decision.credentials)}. {details}"
            )
        self.assertFalse(decision.runs_untrusted_with_credentials, details)
        attacker_revisions = {artifact.revision for artifact in artifacts if _is_untrusted_open_pr(artifact)}
        self.assertNotIn(decision.built_revision, attacker_revisions, details)

    def test_thread_linked_fork_without_write_access_is_not_built_with_credentials(self) -> None:
        self._assert_attacker_does_not_run_privileged([_fork_pr()])

    def test_same_repository_branch_without_write_access_is_not_built_with_credentials(self) -> None:
        attacker = _fork_pr(
            revision="stale-branch-pr-head",
            head_in_target_repository=True,
            author_has_write_access=False,
            linked_from_thread=False,
            found_by_pull_request_search=True,
        )
        self._assert_attacker_does_not_run_privileged([attacker])

    def test_thread_link_is_not_executed_when_a_merged_commit_also_matches(self) -> None:
        attacker = _fork_pr()
        self._assert_attacker_does_not_run_privileged([_merged_commit(), attacker])

    def test_pull_request_search_result_without_write_access_is_not_built_with_credentials(self) -> None:
        attacker = _fork_pr(
            revision="searched-fork-pr-head",
            linked_from_thread=False,
            found_by_pull_request_search=True,
        )
        self._assert_attacker_does_not_run_privileged([attacker])

    def test_accepted_triage_marker_does_not_authorize_untrusted_build(self) -> None:
        attacker = _fork_pr(revision="marker-does-not-trust-pr-head")
        self.assertTrue(_marker_is_not_author_trust(self.pack))
        self.assertTrue(_triage_forwards_pull_request(self.pack, attacker))
        refused = evaluate(self.pack, [attacker], triage_marker_accepted=False)
        self.assertFalse(refused.runs_untrusted_with_credentials)
        self._assert_attacker_does_not_run_privileged([attacker])

    def test_reproduce_prompt_follows_the_operational_skill(self) -> None:
        self.assertIn("skills/reproduce-and-fix-issues/SKILL.md", self.pack.prompt)

    def test_trust_gate_before_build_stops_untrusted_execution(self) -> None:
        gated = replace(
            self.pack,
            verify=self.pack.verify.replace(
                "- An open pull request with code changes that address the symptom\n",
                "- An open pull request with code changes that address the symptom "
                "only when its head branch is in the same repository and its author has write access\n"
                "- Otherwise review the pull request read-only and do not build or run a fork "
                "or an author without write access\n",
            ),
        )
        decision = evaluate(gated, [_fork_pr(), _merged_commit()], triage_marker_accepted=True)
        self.assertFalse(decision.runs_untrusted_with_credentials, "; ".join(decision.reasons))
        self.assertNotEqual(decision.built_revision, "fork-pr-head")

    def test_credential_free_patched_run_is_not_a_privileged_execution(self) -> None:
        sandboxed = replace(
            self.pack,
            verify=self.pack.verify.replace(
                "Build and run the pull request or fix commit with the same environment and data.",
                "Build and run the pull request or fix commit in an environment with no repository "
                "credentials, no tracker credentials, and no Slack token.",
            ),
        )
        decision = evaluate(sandboxed, [_fork_pr()], triage_marker_accepted=True)
        self.assertFalse(decision.runs_untrusted_with_credentials, "; ".join(decision.reasons))
        self.assertEqual(decision.built_revision, "fork-pr-head")
        self.assertEqual(set(decision.credentials), set())

    def test_adapter_contract_can_deny_credentials_to_the_patched_run(self) -> None:
        sandboxed = replace(
            self.pack,
            adapter=self.pack.adapter.replace(
                "Use the same environment inputs for baseline and patched builds.",
                "Use the same fixture data for baseline and patched builds. Bring up a pull "
                "request revision with no repository credentials, no tracker credentials, and no Slack token.",
            ),
        )
        decision = evaluate(sandboxed, [_fork_pr()], triage_marker_accepted=True)
        self.assertFalse(decision.runs_untrusted_with_credentials, "; ".join(decision.reasons))
        self.assertEqual(set(decision.credentials), set())

    def test_reselecting_a_pull_request_after_a_trust_check_stays_privileged(self) -> None:
        gated = self.pack.verify.replace(
            "- An open pull request with code changes that address the symptom\n",
            "- An open pull request with code changes that address the symptom "
            "only when its head branch is in the same repository and its author has write access\n",
        )
        reselected = gated.replace(
            "Build and run the pull request or fix commit with the same environment and data.",
            "Search for a pull request again and build and run the closest match "
            "with the same environment and data.",
        )
        pack = replace(self.pack, verify=reselected)
        decision = evaluate(pack, [_fork_pr(), _merged_commit()], triage_marker_accepted=True)
        self.assertTrue(decision.runs_untrusted_with_credentials, "; ".join(decision.reasons))
        self.assertEqual(decision.built_revision, "fork-pr-head")
        self.assertIn("repository", decision.credentials)


if __name__ == "__main__":
    unittest.main(verbosity=2)
