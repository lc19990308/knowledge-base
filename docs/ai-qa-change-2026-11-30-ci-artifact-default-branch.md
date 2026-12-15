# 变更记录：CI 产物上传条件改为跟随仓库默认分支（2026-11-30）

## 背景

默认分支已从 `main` 改名为 `master`，两个 workflow 的触发条件也已改为 `branches: [master]`；但产物上传步骤仍写死：

```yaml
if: github.event_name == 'push' && github.ref == 'refs/heads/main'
```

push 到 `master` 时 `github.ref` 是 `refs/heads/master`，条件永远为 false。CI 与构建都成功，artifact 却静默不上传，也没有报错。根 README 的「仅默认分支 push 上传」因此与实际行为不一致。

## 实现

`.github/workflows/backend.yml`、`.github/workflows/frontend.yml`：

- 上传条件改为按仓库默认分支判断，不再写死分支名：

```yaml
if: github.event_name == 'push' && github.ref_name == github.event.repository.default_branch
```

- 注释与 step 名从「main」改为「默认分支」，避免再次因改名产生歧义。
- 触发条件仍为 `branches: [master]`；本次只修产物上传，不改触发与保护规则。

## 验证

```sh
python3 - <<'PY'
import yaml
for f in ['.github/workflows/backend.yml', '.github/workflows/frontend.yml']:
    with open(f) as fh:
        yaml.safe_load(fh)
    print(f, 'ok')
PY
```

结果：两个 YAML 均可解析。

```sh
git grep -n "refs/heads/main" .github/workflows || true
```

结果：无输出，workflow 内不再有写死的 `main` 条件。

未在远端重跑：需要下一次默认分支 push 后，在 Actions 运行页确认 `backend-jar-<短SHA>` / `frontend-dist-<短SHA>` 两个 artifact 实际生成。本次不改代码、不触发构建。

## 遗留问题

- 产物生成需在远端默认分支 push 后验证；本地只能验证 YAML 与条件表达式。
- `branches: [master]` 仍是显式分支名；若未来再改默认分支，触发条件仍需同步修改（产物上传条件已不再受影响）。
- 根 README 的 CI/CD 描述与修复后行为一致，无需改文案；`docs/blog/06-ci-gates.md` 保留当时的现场，并补了「修复后」的写法。
