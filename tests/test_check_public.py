"""check-public.sh and the pre-commit hook: what is scanned is what git would record, and what could not be scanned is not clean."""
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
SECRET = "Zanzibar Project"   # stands in for a private name
HOME_PATH = "/Users" + "/someone/x"   # in two pieces, or this file is a match itself


def sh(cwd, *a, scrub=None, **extra):
    ident = {f"GIT_{w}_{k}": v for w in ("AUTHOR", "COMMITTER") for k, v in (("NAME", "t"), ("EMAIL", "t@users.noreply.github.com"))}
    env = {"PATH": os.environ["PATH"], "HOME": str(cwd), "PULT_SCRUB_FILE": str(scrub or Path(cwd).parent / "scrub.txt"), **ident, **extra}
    return subprocess.run([str(x) for x in a], cwd=cwd, capture_output=True, text=True, errors="replace", env=env)


@pytest.fixture
def repo(tmp_path):
    """A repository with the hook installed the way `make hooks` does it, and a personal list with one name."""
    (tmp_path / "scrub.txt").write_text("# names\nzanzibar")   # no newline at the end: the last line counts too
    work = tmp_path / "work"
    (work / "scripts").mkdir(parents=True)
    for f in ("pre-commit", "check-public.sh"):
        shutil.copy(SCRIPTS / f, work / "scripts" / f)
    sh(work, "git", "init", "-q", "-b", "main")
    (work / "a.txt").write_text("hello\n")
    sh(work, "git", "add", "-A")
    assert sh(work, "git", "commit", "-qm", "one").returncode == 0
    (work / ".git/hooks").mkdir(exist_ok=True)
    (work / ".git/hooks/pre-commit").symlink_to(work / "scripts/pre-commit")
    return work


def commits(work):
    return int(sh(work, "git", "rev-list", "--count", "HEAD").stdout)


def test_a_value_staged_and_then_removed_from_the_working_copy_is_refused(repo):
    (repo / "a.txt").write_text(f"{SECRET}\n")
    sh(repo, "git", "add", "a.txt")
    (repo / "a.txt").write_text("hello again\n")
    r = sh(repo, "git", "commit", "-qm", "two")
    assert r.returncode != 0 and commits(repo) == 1
    assert "personal: a.txt:1:" in r.stdout + r.stderr


def test_a_value_only_in_the_working_copy_does_not_stop_a_clean_commit(repo):
    (repo / "b.txt").write_text("fine\n")
    sh(repo, "git", "add", "b.txt")
    (repo / "a.txt").write_text(f"{SECRET}\n")
    assert sh(repo, "git", "commit", "-qm", "two").returncode == 0
    # `git commit --only` builds its own index: the hook must read that one
    assert sh(repo, "git", "commit", "-qm", "three", "--only", "a.txt").returncode != 0
    assert commits(repo) == 2


def test_an_unstaged_allow_line_does_not_excuse_a_staged_value(repo):
    (repo / "a.txt").write_text(f"home {HOME_PATH}\n")
    sh(repo, "git", "add", "a.txt")
    (repo / "scripts/scrub-allow.txt").write_text("^a.txt$\tsomeone\n")
    assert sh(repo, "scripts/check-public.sh").returncode == 0
    assert sh(repo, "scripts/check-public.sh", "--staged").returncode == 1
    sh(repo, "git", "add", "scripts/scrub-allow.txt")
    assert sh(repo, "scripts/check-public.sh", "--staged").returncode == 0


@pytest.mark.parametrize("name", ["with space.txt", "new\nline.txt", "co:lon.txt", "кириллица.txt", "'quote.txt"])
@pytest.mark.parametrize("mode", [[], ["--staged"]])
def test_no_file_name_hides_a_file(repo, name, mode):
    (repo / name).write_text(f"{SECRET}\n")
    sh(repo, "git", "add", "-A")
    assert sh(repo, "scripts/check-public.sh", *mode).returncode == 1


def test_a_checkout_filter_does_not_hide_what_the_commit_records(repo):
    sh(repo, "git", "config", "filter.mask.smudge", "sed s/Zanzibar/hidden/")
    sh(repo, "git", "config", "filter.mask.clean", "cat")
    (repo / ".gitattributes").write_text("*.txt filter=mask\n")
    (repo / "a\tb.txt").write_text(f"{SECRET}\n")   # a tab in the name: `git ls-files -s` separates the path with one
    sh(repo, "git", "add", "-A")
    r = sh(repo, "git", "commit", "-qm", "two")
    assert r.returncode != 0 and commits(repo) == 1
    assert "personal: a\tb.txt:1:" in r.stdout + r.stderr


def test_two_staged_names_that_are_one_file_on_this_disk_are_never_half_scanned(repo):
    oid = subprocess.run(["git", "hash-object", "-w", "--stdin"], cwd=repo, input=f"{SECRET}\n", capture_output=True, text=True, check=True).stdout.strip()
    fine = sh(repo, "git", "rev-parse", "HEAD:a.txt").stdout.strip()
    for name, blob in (("NAME.txt", oid), ("name.txt", fine)):
        assert sh(repo, "git", "-c", "core.ignorecase=false", "update-index", "--add", "--cacheinfo", f"100644,{blob},{name}").returncode == 0
    assert sh(repo, "scripts/check-public.sh", "--staged").returncode in (1, 2)   # 1 where the disk tells them apart


def test_the_target_of_a_staged_symlink_is_content(repo):
    (repo / "link").symlink_to(HOME_PATH)
    sh(repo, "git", "add", "link")
    assert sh(repo, "scripts/check-public.sh", "--staged").returncode == 1


def test_what_cannot_be_scanned_is_refused_not_clean(repo, tmp_path):
    (tmp_path / "scrub.txt").write_text("zanz(ibar\n")   # not a regex
    assert sh(repo, "scripts/check-public.sh").returncode == 2
    (tmp_path / "scrub.txt").write_text("zanzibar\n")
    assert sh(repo, "scripts/check-public.sh").returncode == 0
    (repo / "a.txt").chmod(0)
    assert sh(repo, "scripts/check-public.sh").returncode == 2
    assert sh(repo, "scripts/check-public.sh", "--stagd").returncode == 2


@pytest.mark.parametrize("broken", ["no permission", "a dangling link", "a directory"])
def test_a_personal_list_that_cannot_be_read_is_refused_not_clean(repo, tmp_path, broken):
    scrub = tmp_path / "scrub.txt"
    if broken == "no permission":
        scrub.chmod(0)
    else:
        scrub.unlink()
        scrub.mkdir() if broken == "a directory" else scrub.symlink_to(tmp_path / "gone")
    for mode in ([], ["--staged"], ["--history"]):
        r = sh(repo, "scripts/check-public.sh", *mode)
        assert r.returncode == 2 and "clean" not in r.stdout, r.stdout + r.stderr


def test_history_finds_a_personal_value_a_later_commit_removed(repo):
    (repo / ".git/hooks/pre-commit").unlink()   # a clone where `make hooks` was never run
    for text in (f"{SECRET}\n", "hello\n"):
        (repo / "a.txt").write_text(text)
        assert sh(repo, "git", "commit", "-qam", "edit").returncode == 0
    assert sh(repo, "scripts/check-public.sh").returncode == 0
    r = sh(repo, "scripts/check-public.sh", "--history")
    assert r.returncode == 1 and "personal (history)" in r.stdout


def test_a_deleted_file_is_not_a_scan_failure(repo):
    (repo / "a.txt").unlink()
    assert sh(repo, "scripts/check-public.sh").returncode == 0


BINARY = {   # what grep reports without its line, or passes over: a NUL byte, a byte that is not UTF-8
    "nul before": b"x\0" + SECRET.encode() + b"\n",
    "nul after": SECRET.encode() + b"\0x\n",
    "nul far away": b"fine\n" * 40000 + b"x\0" + SECRET.encode(),
    "latin-1": b"caf\xe9 " + SECRET.encode() + b"\n",
}


@pytest.mark.parametrize("locale", ["C", "en_US.UTF-8"])
@pytest.mark.parametrize("body", BINARY.values(), ids=BINARY.keys())
def test_a_value_in_a_binary_file_is_refused(repo, body, locale):
    (repo / "data.bin").write_bytes(body)
    for mode in ([], ["--staged"]):
        r = sh(repo, "scripts/check-public.sh", *mode, LC_ALL=locale)
        assert r.returncode == (0 if mode else 1), r.stdout + r.stderr   # not staged yet
    sh(repo, "git", "add", "data.bin")
    r = sh(repo, "git", "commit", "-qm", "two", LC_ALL=locale)
    assert r.returncode != 0 and commits(repo) == 1
    assert "personal: data.bin:" in r.stdout + r.stderr


def test_a_clean_binary_file_is_clean(repo):
    (repo / "data.bin").write_bytes(b"fine\0\xff\xfe also fine\n")
    sh(repo, "git", "add", "data.bin")
    assert sh(repo, "git", "commit", "-qm", "two").returncode == 0


def test_an_allowed_match_does_not_excuse_the_rest_of_a_binary_file(repo):
    """A binary file is often one long line: the fine address next to a real one, and the allow-listed text file listed after it."""
    (repo / "a.bin").write_bytes(b"a@example.com\0 " + b"someone@" + b"mail.test\0")
    (repo / "b.txt").write_text(f"home {HOME_PATH}\n")
    (repo / "scripts/scrub-allow.txt").write_text("^b.txt$\tsomeone\n")
    r = sh(repo, "scripts/check-public.sh")
    assert r.returncode == 1
    assert [ln.split(":")[1].strip() for ln in r.stdout.splitlines()] == ["a.bin"] * len(r.stdout.splitlines())
    (repo / "a.bin").write_bytes(b"a@example.com\0 fine")
    assert sh(repo, "scripts/check-public.sh").returncode == 0


REAL = "someone@" + "mail.test"   # in two pieces, or this file is a match itself


@pytest.mark.parametrize("line", [f"write to a@example.com or {REAL}", f"{REAL}, a@example.org", f"a@example.com{'.priv' + 'ate.test'}", "a@example.com key " + "xoxb-" + "0a1b2c3d4e5f"])
def test_a_fine_address_does_not_excuse_the_rest_of_its_line(repo, line):
    (repo / ".git/hooks/pre-commit").unlink()
    fine = "a@example.com, b@example.org, 1+me@users.noreply.github.com and noreply@mail.test\n"
    (repo / "a.txt").write_text(fine)
    sh(repo, "git", "add", "a.txt")
    for mode in ([], ["--staged"], ["--history"]):
        r = sh(repo, "scripts/check-public.sh", *mode)
        assert r.returncode == 0, r.stdout + r.stderr
    (repo / "a.txt").write_text(line + "\n")
    sh(repo, "git", "add", "a.txt")
    for mode in ([], ["--staged"]):
        assert sh(repo, "scripts/check-public.sh", *mode).returncode == 1, mode
    assert sh(repo, "git", "commit", "-qm", "two").returncode == 0
    (repo / "a.txt").write_text(fine)
    assert sh(repo, "git", "commit", "-qam", "three").returncode == 0
    r = sh(repo, "scripts/check-public.sh", "--history")
    assert r.returncode == 1 and "generic (history" in r.stdout


ACCOUNT = "1357" + "2468"   # in two pieces too: a number this long is a match


def test_history_accepts_the_account_id_in_a_github_noreply_address(repo):
    """An author line or a trailer of a commit that is already public cannot be edited, so refusing it would block every release after it."""
    def commit(message, email="dev@example.com"):
        r = sh(repo, "git", "commit", "-q", "--allow-empty", "-m", message, GIT_AUTHOR_EMAIL=email)
        assert r.returncode == 0, r.stdout + r.stderr
        return sh(repo, "scripts/check-public.sh", "--history")

    bot = f"{ACCOUNT}+dependabot[bot]@users.noreply.github.com"
    r = commit(f"two\n\nCo-authored-by: dev <{ACCOUNT}+dev@users.noreply.github.com>\nCo-authored-by: bot <{bot}>", f"{ACCOUNT}+dev@users.noreply.github.com")
    assert r.returncode == 0, r.stdout + r.stderr
    scrub = repo.parent / "ids.txt"
    scrub.write_text(ACCOUNT + "\n")
    r = sh(repo, "scripts/check-public.sh", "--history", PULT_SCRUB_FILE=str(scrub))
    assert r.returncode == 1 and "personal (history)" in r.stdout
    r = commit(f"chat {ACCOUNT}, by <{ACCOUNT}+dev@users.noreply.github.com>")
    assert r.returncode == 1 and "generic (history" in r.stdout


@pytest.mark.parametrize("secret", ["ghp_" + "0a1b2c3d4e" * 3, "ghp_" + "0a1b2" * 5 + "12345"], ids=["ends in a letter", "ends in digits, like an id"])
def test_history_still_finds_a_token_glued_to_a_noreply_address(repo, secret):
    assert sh(repo, "git", "commit", "-q", "--allow-empty", "-m", f"by {secret}+dev@users.noreply.github.com").returncode == 0
    assert sh(repo, "scripts/check-public.sh", "--history").returncode == 1


@pytest.mark.parametrize("locale", ["C", "en_US.UTF-8"])
@pytest.mark.parametrize("body", BINARY.values(), ids=BINARY.keys())
def test_history_reads_binary_files_too(repo, body, locale):
    (repo / ".git/hooks/pre-commit").unlink()
    for content in (body, b"fine\n"):
        (repo / "data.bin").write_bytes(content)
        sh(repo, "git", "add", "data.bin")
        assert sh(repo, "git", "commit", "-qm", "edit").returncode == 0
    assert sh(repo, "scripts/check-public.sh", LC_ALL=locale).returncode == 0
    assert sh(repo, "scripts/check-public.sh", "--history", LC_ALL=locale).returncode == 1


def test_code_and_docs_are_in_english():
    """A Cyrillic letter outside a translation or a test string is a quotation: what the owner wrote in his chat does not belong in public code, only what the code does about it."""
    root = SCRIPTS.parent
    files = subprocess.run(["git", "ls-files", "-z", "--", "*.ts", "*.py", "*.sh", "*.mjs", "*.sql", "*.json", "*.txt", "*.md"], cwd=root, capture_output=True, text=True, check=True).stdout.split("\0")
    checked = [f for f in files if f and "/locales/" not in f and not f.startswith("tests/") and not f.endswith(".test.ts") and (root / f).is_file()]
    assert len(checked) > 50
    assert [f for f in checked if re.search("[\u0400-\u04ff]", (root / f).read_text(encoding="utf-8"))] == []
