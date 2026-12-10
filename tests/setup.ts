// Inherited repository variables (a git hook sets them) would point test commands at a real repository.
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) {
  delete process.env[name];
}
