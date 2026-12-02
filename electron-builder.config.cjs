const [owner, repo] = (process.env.GITHUB_REPOSITORY || "").split("/");

module.exports = {
  appId: "com.opencode-manager.desktop",
  productName: "OpenCode Manager",
  directories: {
    output: "release",
  },
  files: [
    "out/**/*",
  ],
  win: {
    target: "nsis",
    signAndEditExecutable: false,
    artifactName: "OpenCode-Manager-Setup-${version}.${ext}",
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
  },
  publish: owner && repo ? [{
    provider: "github",
    owner,
    repo,
    releaseType: "release",
  }] : [],
};
