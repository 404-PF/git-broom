---
name: create-release
description: 'Create GitHub releases with automated versioning and changelog generation. Use for: publishing releases, creating tags, generating release notes, version bumping, semantic versioning.'
user-invocable: true
---

# Create GitHub Release

## When to Use
- Publishing a new version of your software
- Creating a GitHub release with tag and changelog
- Automating semantic versioning based on commit history
- Generating release notes from conventional commits

## Procedure

### 1. Analyze Recent Commits

Gather recent commits to determine the appropriate version bump:

```bash
# Get commits since last tag (or all commits if no tags exist)
git log --oneline --no-merges $(git describe --tags --abbrev=0 2>/dev/null || echo "HEAD")..HEAD
```

**Version determination rules:**
- **Major (X.0.0)**: If any commit contains `BREAKING CHANGE` or starts with `feat!:` or `refactor!:`
- **Minor (x.Y.0)**: If any commit starts with `feat:`
- **Patch (x.y.Z)**: For bug fixes (`fix:`), docs (`docs:`), chores (`chore:`), or other changes

### 2. Determine Next Version

```bash
# Get current version from latest tag (strip leading 'v')
LATEST_TAG=$(git describe --tags --abbrev=0 2>/dev/null | sed 's/^v//')
# Default to 0.0.0 if no tags exist
CURRENT_VERSION=${LATEST_TAG:-0.0.0}

# Parse version components
IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT_VERSION"

# Determine bump type based on commits
# (Check for breaking changes, features, or fixes as described above)
```

### 3. Generate Changelog

Use the [update-changelog](../update-changelog/SKILL.md) skill to generate the changelog entry for this release. Follow the procedure in that skill to:

1. Categorize commits into Keep a Changelog sections (Added, Changed, Fixed, etc.)
2. Write the entry to `CHANGELOG.md`
3. Show the diff and get user confirmation before saving

### 4. Bump Version and Push the Release Commit

The workflow tags the checked-out ref and publishes the version in `package.json`, so both must match the release tag before dispatch. Commit and push them from the branch you will release from:

```bash
RELEASE_REF=$(git branch --show-current)
[ -n "$RELEASE_REF" ] || { echo "Release from a branch, not a detached HEAD" >&2; exit 1; }
npm version "$NEW_VERSION" --no-git-tag-version &&
git add package.json package-lock.json CHANGELOG.md &&
git commit -m "chore(release): v$NEW_VERSION" &&
git push origin "HEAD:refs/heads/$RELEASE_REF"
```

### 5. Run the Release Workflow

Do not create tags or GitHub releases by hand. The `Release` workflow (`.github/workflows/release.yml`) creates and pushes the tag if it does not exist, creates a draft GitHub release with generated notes, and publishes the package once the release is made public. Dispatch it from the pushed release ref and wait for the draft run to finish. The run is titled `Release v$NEW_VERSION`, so it can be found by title:

```bash
RELEASE_REF=$(git branch --show-current)
gh workflow run release.yml --ref "$RELEASE_REF" -f tag="v$NEW_VERSION" || exit 1

find_run() {
  gh run list --workflow release.yml --event "$1" --limit 20 \
    --json databaseId,displayTitle \
    --jq ".[] | select(.displayTitle == \"Release v$NEW_VERSION\") | .databaseId" | head -n 1
}

RUN_ID=""
for _ in $(seq 30); do
  RUN_ID=$(find_run workflow_dispatch)
  [ -n "$RUN_ID" ] && break
  sleep 5
done
[ -n "$RUN_ID" ] || { echo "Dispatched Release v$NEW_VERSION run not found" >&2; exit 1; }
gh run watch "$RUN_ID" --exit-status
```

### 6. Publish the Draft Release

Review the draft's generated notes, then make the release public. The npm package is published only once the release is public:

```bash
gh release edit "v$NEW_VERSION" --draft=false
```

### 7. Verify Release

```bash
find_run() {
  gh run list --workflow release.yml --event "$1" --limit 20 \
    --json databaseId,displayTitle \
    --jq ".[] | select(.displayTitle == \"Release v$NEW_VERSION\") | .databaseId" | head -n 1
}

# Wait for the publish run triggered by the release, then confirm the release is public
RUN_ID=""
for _ in $(seq 30); do
  RUN_ID=$(find_run release)
  [ -n "$RUN_ID" ] && break
  sleep 5
done
[ -n "$RUN_ID" ] || { echo "Publish run for v$NEW_VERSION not found" >&2; exit 1; }
gh run watch "$RUN_ID" --exit-status &&
gh release view "v$NEW_VERSION"
```

## Completion Checklist

After executing the skill:
- [ ] Version was correctly determined from commit history
- [ ] Changelog includes all relevant commits since last release
- [ ] `Release` workflow run succeeded
- [ ] Git tag exists on remote (created by the workflow)
- [ ] GitHub release exists with proper title and notes
- [ ] Release is marked as latest (unless specified otherwise)

## Error Handling

- **No commits found**: If no changes since last tag, ask user to confirm if they want to proceed
- **Tag already exists**: Offer to update the existing release or choose a different version
- **Push failed**: Check for remote permissions or network issues
- **GitHub CLI not installed**: Provide installation instructions: `brew install gh` or see https://cli.github.com/

## Advanced Options

For advanced users, the skill can support:
- Pre-release versions (e.g., `v1.0.0-beta.1`)
- Draft releases (not immediately published)
- Custom release notes beyond auto-generated changelog
- Attaching binary assets to the release

## Example Usage

```
/create-release
```

The skill will:
1. Analyze commits since last tag
2. Determine next semantic version
3. Generate changelog
4. Commit and push the version bump and changelog
5. Dispatch the `Release` workflow, which creates the tag and a draft GitHub release with notes
6. Provide confirmation with release URL
