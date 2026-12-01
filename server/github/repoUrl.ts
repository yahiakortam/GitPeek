export interface RepoRef {
  owner: string;
  repo: string;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

export class InvalidRepoError extends Error {}

export function parseRepoUrl(input: string): RepoRef {
  const text = input.trim();
  if (text.length === 0 || text.length > 300) {
    throw new InvalidRepoError("Enter a GitHub repository URL such as https://github.com/BerriAI/lens");
  }

  let segments: string[];
  if (/^[^/\s]+\/[^/\s]+$/.test(text) && !text.includes(":")) {
    segments = text.split("/");
  } else {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new InvalidRepoError("That is not a valid URL. Use https://github.com/owner/repository");
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || url.port !== "") {
      throw new InvalidRepoError("Only public repositories on https://github.com are supported");
    }
    if (url.username || url.password) {
      throw new InvalidRepoError("Repository URLs must not contain credentials");
    }
    segments = url.pathname.split("/").filter(Boolean);
    if (segments.length < 2) {
      throw new InvalidRepoError("The URL must include both the owner and the repository name");
    }
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  if (!OWNER.test(owner)) {
    throw new InvalidRepoError(`"${owner}" is not a valid GitHub owner name`);
  }
  if (!REPO.test(repo) || repo === "." || repo === "..") {
    throw new InvalidRepoError(`"${repo}" is not a valid GitHub repository name`);
  }
  return { owner, repo };
}

export function repoSlug(ref: RepoRef): string {
  return `${ref.owner}/${ref.repo}`;
}
