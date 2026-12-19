#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only

main() {
    set -eu

    fail() { printf '%s\n' "$*" >&2; exit 1; }

    install_dir=${HOME:-}/wakeweave
    domain=
    domain_set=false
    upgrade=false
    dry_run=false
    print_claim_code=false
    verify_attestation=false
    while [ "$#" -gt 0 ]; do
        case $1 in
            --dir) [ "$#" -ge 2 ] || fail 'Specify a directory for --dir. 请为 --dir 指定目录。'; install_dir=$2; shift ;;
            --domain) [ "$#" -ge 2 ] || fail 'Specify a hostname for --domain. 请为 --domain 指定域名。'; domain=$2; domain_set=true; shift ;;
            --upgrade) upgrade=true ;;
            --dry-run) dry_run=true ;;
            --print-claim-code) print_claim_code=true ;;
            --verify-attestation) verify_attestation=true ;;
            -h|--help)
                printf '%s\n' 'Usage: install.sh [--dir DIR] [--domain HOST] [--upgrade] [--dry-run] [--verify-attestation] [--print-claim-code] [--help]' \
                    'Use --dry-run to print the plan without Docker. 使用 --dry-run 可在没有 Docker 的机器上预览。' \
                    'Use --verify-attestation with an installer for a published version. 使用 --verify-attestation 验证指定发行版的构建溯源。' \
                    'Use --print-claim-code to disclose the claim code to automation. 使用 --print-claim-code 可向自动化输出领取码。'
                exit 0 ;;
            *) fail "Unknown option $1. Use --help. 未知参数 $1，请用 --help。" ;;
        esac
        shift
    done

    [ -n "${HOME:-}" ] || fail 'HOME is not set. HOME 未设置。'
    case $install_dir in
        '') fail 'The installation directory cannot be empty. 安装目录不能为空。' ;;
        /*) ;;
        *) install_dir=$PWD/$install_dir ;;
    esac
    case $install_dir in
        *'
'*) fail 'The installation directory cannot contain newlines. 安装目录不能含换行。' ;;
    esac

    env_file=$install_dir/.env
    compose_file=$install_dir/compose.yaml
    release_url=${WAKEWEAVE_RELEASE_URL:-}
    git_url=${WAKEWEAVE_GIT_URL:-}
    if [ -z "$release_url$git_url" ]; then release_url='https://github.com/synergia-ai/wakeweave/releases/latest/download/source.tar.gz'; fi
    release_sha256=${RELEASE_SHA256:-}
    git_commit=${GIT_COMMIT:-}
    packaged_sha256=''
    release_signature_url='https://github.com/synergia-ai/wakeweave/releases/latest/download/source.tar.gz.sig'
    release_signing_public_key='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEF1WePd2HOOHi8l7GCoxBCXoS/GN1
B4i6o0DCMlg3abgEf63uj3FdNx3XpGuvac5obH0O2v9Mafs6OSGjwFdksg==
-----END PUBLIC KEY-----'
    release_repository='https://github.com/synergia-ai/wakeweave'
    project=
    previous_source=
    if [ "$upgrade" = true ]; then
        if [ -f "$env_file" ]; then
            project=$(sed -n 's/^WAKEWEAVE_PROJECT=//p' "$env_file")
            if [ "$domain_set" = false ]; then domain=$(sed -n 's/^DOMAIN=//p' "$env_file"); fi
            if [ -f "$install_dir/source-path" ]; then IFS= read -r previous_source < "$install_dir/source-path" || :; fi
        elif [ "$dry_run" = false ]; then
            fail 'No .env found. Remove --upgrade for a new installation. 安装目录缺少 .env。首次安装请去掉 --upgrade。'
        fi
    elif [ -e "$env_file" ]; then
        fail 'An .env file already exists. Use --upgrade. 安装目录已有 .env。升级请加 --upgrade。'
    fi

    if [ -n "$domain" ]; then
        domain=$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]')
        case $domain in
            .*|*.|*..*|*[!a-z0-9.-]*|*-.*|*.-*|-*|*-) fail 'Enter a DNS hostname such as console.example.com. 请填写 DNS 域名，例如 console.example.com。' ;;
            *.*) ;;
            *) fail 'Enter a fully qualified hostname such as console.example.com. 请填写完整 DNS 域名，例如 console.example.com。' ;;
        esac
    elif [ "$domain_set" = true ]; then
        fail 'Specify a hostname for --domain. 请为 --domain 指定域名。'
    fi

    compose() {
        if [ -n "$domain" ]; then set -- --profile https "$@"; fi
        if [ -f "$install_dir/compose.memory.yaml" ]; then
            set -- --env-file "$install_dir/.env.memory" -f "$install_dir/compose.memory.yaml" "$@"
        fi
        if [ -f "$install_dir/compose.agy.yaml" ]; then
            set -- -f "$install_dir/compose.agy.yaml" "$@"
        fi
        run docker compose -p "${project:-<project-name>}" --env-file "$env_file" -f "$compose_file" "$@"
    }

    run() {
        if [ "$dry_run" = true ]; then
            for arg do
                quoted=$(printf '%s' "$arg" | sed "s/'/'\\\\''/g")
                printf "'%s' " "$quoted"
            done
            printf '\n'
        else
            "$@"
        fi
    }

    print_address() {
        if [ -n "$domain" ]; then
            printf 'Console / 控制台 https://%s\n' "$domain"
        else
            printf '%s\n' 'Console / 控制台 http://127.0.0.1:8787' 'For a remote host, run / 远程主机请运行 ssh -L 8787:127.0.0.1:8787 user@server'
        fi
    }

    verify_digest() {
        verified=$(python3 -I - "$1" "$2" <<'PY'
import hashlib
import sys

with open(sys.argv[1], "rb") as source:
    digest = hashlib.sha256()
    for chunk in iter(lambda: source.read(1024 * 1024), b""):
        digest.update(chunk)
if digest.hexdigest() != sys.argv[2].lower():
    sys.exit("SHA-256 mismatch / SHA-256 摘要不匹配\n"
             "源码包可能没下完整，也可能被换过。安装已停止，没有改动已有安装。请重跑一次；仍不匹配就不要安装，到项目发行页核对。\n"
             "The archive may be incomplete or replaced. Installation stopped and nothing existing was changed. "
             "Run it again. If it still fails, do not install and check the project release page.")
print("OK")
PY
        ) || exit 1
        [ "$verified" = OK ] || fail 'Missing verification result. 未取得摘要校验结果。'
        printf '%s\n' 'SHA-256 摘要已校验' 'SHA-256 verified.'
    }

    verify_provenance() {
        if [ "$verify_attestation" = false ]; then
            printf '%s\n' 'GitHub 构建溯源未验证（未启用）。' 'GitHub build provenance not verified (not requested).'
            return
        fi
        repository=${release_repository#https://}
        tag_path=${release_url#"$release_repository/releases/download/"}
        tag=$(python3 -I -c 'from urllib.parse import unquote; import sys; print(unquote(sys.argv[1]))' "${tag_path%/source.tar.gz}")
        gh attestation verify "$archive" --hostname "${repository%%/*}" --repo "${repository#*/}" \
            --source-ref "refs/tags/$tag" --signer-workflow "${repository#*/}/.github/workflows/release.yml" >&2 \
            || fail 'Release provenance verification failed. 发行溯源验证失败。安装已停止。请确认 gh 已登录且能联网；仍失败就不要安装这个包。Installation stopped. Check that gh is signed in and online. If it still fails, do not install this archive.'
        printf '%s\n' 'GitHub 构建溯源已验证。' 'GitHub build provenance verified.'
    }

    verify_signature() {
        if [ -z "$release_signature_url$release_signing_public_key" ]; then
            printf '%s\n' '分离签名未验证（未配置公钥）。' 'Detached signature not verified (no signing key configured).'
            return
        fi
        [ -n "$release_signature_url" ] && [ -n "$release_signing_public_key" ] \
            || fail 'Incomplete release signature configuration. 发布验签配置不完整。安装器里缺公钥或签名地址，没法核对是谁发布的。安装已停止，请从项目发行页重新下载安装器。The installer is missing its public key or signature URL. Installation stopped. Download the installer again from the project release page.'
        command -v openssl >/dev/null 2>&1 || fail 'OpenSSL is required for signature verification. 验签需要 OpenSSL。'
        printf '%s\n' "$release_signing_public_key" > "$release_dir/signing-key.pem"
        curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 30 --max-filesize 536870912 --url "$release_signature_url" -o "$release_dir/release.sig" \
            || fail 'Could not download the release signature. 签名文件下载失败，没法验签。安装已停止，请检查网络后重跑。Installation stopped. Check the network and run it again.'
        openssl dgst -sha256 -verify "$release_dir/signing-key.pem" -signature "$release_dir/release.sig" "$archive" >/dev/null \
            || fail 'Release signature verification failed. 发布验签失败。签名和源码包对不上，不要安装这个包。安装已停止。The signature does not match this archive. Installation stopped. Do not install it.'
        unlink "$release_dir/signing-key.pem"
        unlink "$release_dir/release.sig"
        printf '%s\n' '分离签名已验证。' 'Detached signature verified.'
    }

    # 归档摘要只证明字节没变。再按随包清单逐个核对，清单和文件不一致时在构建前停下。
    verify_source_list() {
        verified=$(python3 -I - "$source_dir" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1]).resolve()
try:
    files = json.loads((root / "public-export.lock.json").read_text("utf-8"))["files"]
    if not files:
        raise ValueError("empty file list / 清单是空的")
    expected = {"public-export.lock.json"}
    for item in files:
        rel = item["path"]
        parts = rel.split("/")
        if not rel or rel.startswith("/") or "\\" in rel or any(p in ("", ".", "..") for p in parts):
            raise ValueError(f"invalid path: {rel}")
        if rel in expected:
            raise ValueError(f"duplicate path: {rel}")
        expected.add(rel)
        path = root.joinpath(*parts)
        if path.is_symlink() or not path.is_file():
            raise ValueError(rel)
        data = path.read_bytes()
        mode = format(path.stat().st_mode & 0o777, "04o")
        if (len(data), hashlib.sha256(data).hexdigest(), mode) != (item["size"], item["sha256"], item["mode"]):
            raise ValueError(rel)
    actual = set()
    for p in root.rglob("*"):
        if p.is_symlink():
            raise ValueError(f"unexpected symlink: {p.relative_to(root)}")
        if p.is_file():
            actual.add(p.relative_to(root).as_posix())
    extra = sorted(actual - expected)
    if extra:
        raise ValueError(f"unexpected unlocked file: {extra[0]}")
except (OSError, KeyError, TypeError, ValueError) as error:
    sys.exit(f"Source files do not match the release list / 源码和发行清单对不上: {error}\n"
             "这个包被改过或打包有误。安装已停止，没有开始构建。请从项目发行页重新下载。\n"
             "The package was altered or built incorrectly. Installation stopped before the build. "
             "Download it again from the project release page.")
print("OK")
PY
        ) || exit 1
        [ "$verified" = OK ] || fail 'Missing source list result. 未取得清单核对结果。'
    }

    unpack_archive() {
        python3 -I - "$archive" "$source_dir" <<'PY'
import gzip
import pathlib
import shutil
import sys
import tarfile

MAX_FILES = 50_000
MAX_BYTES = 512 * 1024 * 1024
MAX_TAR_BYTES = MAX_BYTES + 32 * 1024 * 1024


class BoundedTar:
    def __init__(self, source):
        self.source = source
        self.remaining = MAX_TAR_BYTES

    def read(self, size):
        if size > self.remaining:
            raise ValueError("archive stream exceeds size limit")
        chunk = self.source.read(size)
        self.remaining -= len(chunk)
        return chunk


def unpack(source, target):
    seen = set()
    size = 0
    # 新建私有暂存目录内只手工生成普通文件和目录，不应用归档内的链接、属主和特殊权限。
    with gzip.open(source, "rb") as stream, tarfile.open(fileobj=BoundedTar(stream), mode="r|") as tar:
        for member in tar:
            if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or member.issparse():
                raise ValueError("unsupported archive member type")
            name = member.name.removeprefix("./")
            if member.name in (".", "./") and member.isdir() and member.size == 0:
                continue
            parts = name.split("/")
            if any(part in ("", ".", "..") for part in parts) or any(c in name for c in "\\\r\n\0"):
                raise ValueError("invalid archive member path")
            if name in seen or len(seen) >= MAX_FILES:
                raise ValueError("duplicate member or too many archive members")
            seen.add(name)
            size += member.size
            if member.size < 0 or size > MAX_BYTES:
                raise ValueError("expanded archive exceeds size limit")
            destination = target.joinpath(*parts)
            if member.isdir():
                if member.size:
                    raise ValueError("nonempty directory member")
                destination.mkdir(mode=0o755, parents=True, exist_ok=True)
            else:
                destination.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
                with tar.extractfile(member) as data, destination.open("xb") as output:
                    shutil.copyfileobj(data, output)
                destination.chmod(0o755 if member.mode & 0o111 else 0o644)


try:
    unpack(sys.argv[1], pathlib.Path(sys.argv[2]))
except (OSError, EOFError, ValueError, tarfile.TarError) as error:
    sys.exit(f"Archive rejected / 归档校验失败: {error}")
PY
    }

    if [ "$dry_run" = true ]; then
        run mkdir -p "$install_dir/releases"
        if [ -n "$release_url" ] || [ -z "$git_url" ] || [ "$verify_attestation" = true ]; then
            run curl --fail --silent --show-error --location --url "${release_url:-<WAKEWEAVE_RELEASE_URL>}" -o "<temporary-directory>/release.tar.gz"
            run verify_digest "<temporary-directory>/release.tar.gz" "${release_sha256:-${packaged_sha256:-<RELEASE_SHA256>}}"
            if [ "$verify_attestation" = true ]; then run verify_provenance; fi
            run verify_signature
            run unpack_archive "<temporary-directory>/release.tar.gz" "<release-source>"
            run verify_source_list "<release-source>"
        fi
        if [ -n "$git_url" ] && [ "$verify_attestation" = false ]; then
            run git fetch --depth 1 -- "$git_url" "${git_commit:-<GIT_COMMIT>}"
            run git archive --format=tar.gz "${git_commit:-<GIT_COMMIT>}"
        fi
        if [ "$upgrade" = true ]; then
            printf 'Reuse Compose project %s and its data volume.\n沿用 Compose 项目 %s 和已有 data 卷。\n' "${project:-<existing-project>}" "${project:-<existing-project>}"
        else
            printf '%s\n' 'Generate a Compose project suffix from /dev/urandom. 从 /dev/urandom 生成 Compose 项目后缀。'
        fi
        printf 'Write / 写入 %s, %s, Caddyfile.\n' "$env_file" "$compose_file"
        compose build --pull app
        compose up -d --wait --wait-timeout 150
        printf '%s\n' 'Read the current claim code from the container. 从容器读取当前领取码。'
        compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"'
        print_address
        exit 0
    fi

    command -v docker >/dev/null 2>&1 || fail 'Install Docker Engine or Docker Desktop with Compose enabled. 请先安装 Docker Engine 或 Docker Desktop，并启用 Docker Compose 插件。'
    docker compose version >/dev/null 2>&1 || fail 'Install Docker Compose v2 or upgrade Docker Desktop. 请安装 Docker Compose v2 插件，或升级 Docker Desktop。'
    [ -n "$release_url$git_url" ] || fail 'Set WAKEWEAVE_RELEASE_URL (release archive) or WAKEWEAVE_GIT_URL (release repository). 请设置 WAKEWEAVE_RELEASE_URL（公开发布包）或 WAKEWEAVE_GIT_URL（公开发布仓库）。'
    command -v python3 >/dev/null 2>&1 || fail 'Python 3.9 or newer is required to verify and unpack releases. 校验和解包需要 Python 3.9 或更新版本。'
    if [ "$verify_attestation" = true ]; then
        [ -n "$release_repository" ] || fail 'Use the installer from a versioned release. 请使用指定发行版的安装器。'
        case $release_url in
            "$release_repository"/releases/download/v*/source.tar.gz) ;;
            *) fail 'Provenance verification requires a versioned release from this repository. 溯源验证要求使用本仓库指定版本的发行包。' ;;
        esac
        command -v gh >/dev/null 2>&1 || fail 'GitHub CLI is required for provenance verification. 验证 GitHub 溯源需要 GitHub CLI。'
    fi
    umask 077
    # 只回收本次新建且仍为空的目录。已有安装和正在写入的目录一律保留。
    new_root=false
    new_releases=false
    [ -d "$install_dir" ] || new_root=true
    [ -d "$install_dir/releases" ] || new_releases=true
    mkdir -p "$install_dir/releases"
    release_dir=$(mktemp -d "$install_dir/releases/release.XXXXXXXX")
    source_dir=$release_dir/source
    archive=$release_dir/release.tar.gz
    staging=true
    cleanup() {
        if [ "$staging" = true ]; then
            # 只清理本次 mktemp 分配的源码目录。Docker 卷由 Compose 独立管理。
            find "$release_dir" -depth -delete
            if [ "$new_releases" = true ]; then rmdir "$install_dir/releases" 2>/dev/null || :; fi
            if [ "$new_root" = true ]; then rmdir "$install_dir" 2>/dev/null || :; fi
        fi
    }
    trap cleanup EXIT
    trap 'exit 1' HUP INT TERM

    fetched=false
    if [ -n "$release_url" ]; then
        release_sha256=${release_sha256:-$packaged_sha256}
        case $release_sha256 in
            *[!0-9a-fA-F]*) fail 'A trusted RELEASE_SHA256 is required. 请提供可信的 RELEASE_SHA256。' ;;
        esac
        [ "${#release_sha256}" -eq 64 ] || fail 'A trusted RELEASE_SHA256 is required. 请提供可信的 RELEASE_SHA256。'
        if curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 30 --max-filesize 536870912 --url "$release_url" -o "$archive"; then
            verify_digest "$archive" "$release_sha256"
            verify_provenance
            verify_signature
            fetched=true
        fi
    fi
    if [ "$fetched" = false ] && [ -n "$git_url" ] && [ "$verify_attestation" = false ]; then
        command -v git >/dev/null 2>&1 || fail 'Install Git to clone the repository. 读取仓库需要 git。'
        case $git_commit in
            *[!0-9a-f]*) fail 'A trusted full GIT_COMMIT is required. 请提供可信的完整 GIT_COMMIT。' ;;
        esac
        case ${#git_commit} in
            40) git_format=sha1 ;;
            64) git_format=sha256 ;;
            *) fail 'A trusted full GIT_COMMIT is required. 请提供可信的完整 GIT_COMMIT。' ;;
        esac
        git_dir=$release_dir/git
        git init --quiet --template= --object-format="$git_format" "$git_dir"
        GIT_TERMINAL_PROMPT=0 git -C "$git_dir" -c fetch.fsckObjects=true -c protocol.ext.allow=never \
            fetch --quiet --depth 1 -- "$git_url" "$git_commit"
        [ "$(git -C "$git_dir" rev-parse --verify 'FETCH_HEAD^{commit}')" = "$git_commit" ] \
            || fail 'Git source commit mismatch. Git 源码提交不匹配。'
        git -C "$git_dir" archive --format=tar.gz "$git_commit" > "$archive"
        find "$git_dir" -depth -delete
        printf '%s\n' 'Git commit verified / Git 提交已校验' \
            'SHA-256 未验证（使用 Git 源码）。' 'SHA-256 not verified (Git source used).' \
            'GitHub 构建溯源未验证（使用 Git 源码）。' 'GitHub build provenance not verified (Git source used).' \
            '分离签名未验证（使用 Git 源码）。' 'Detached signature not verified (Git source used).'
        source_dir=$release_dir/checkout
        fetched=true
    fi
    [ "$fetched" = true ] || fail 'Could not download the release archive. 发布包下载失败或没下完整。安装已停止，没有改动已有安装。请检查网络和磁盘空间后重跑同一条命令。The download failed or stopped early. Nothing existing was changed. Check the network and disk space, then run the same command again.'
    mkdir "$source_dir"
    (umask 022; unpack_archive)
    [ -f "$source_dir/public-export.lock.json" ] && [ -f "$source_dir/deploy/docker/Dockerfile" ] \
        || fail 'The source archive must include public-export.lock.json and the Docker build files at the archive root. 公开源码缺少 public-export.lock.json 或 Dockerfile。'
    verify_source_list
    if [ -z "$project" ]; then
        [ "$upgrade" = false ] || fail 'The installation .env is missing WAKEWEAVE_PROJECT. 安装目录 .env 缺少 WAKEWEAVE_PROJECT。'
        suffix=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
        [ "${#suffix}" -eq 16 ] || fail 'Could not generate a Compose project suffix. 无法生成 Compose 项目后缀。'
        project=wakeweave-$suffix
    fi
    case $project in
        *[!a-z0-9_-]*|[!a-z0-9]*) fail 'The Compose project name in .env is invalid. 安装目录 .env 的项目名无效。' ;;
    esac

    # 先在暂存目录构建，构建失败仍可用原安装目录管理旧服务。
    # 一次性完整写入 compose.env（含相对构建路径），避免切换窗口半写 .env。
    printf 'WAKEWEAVE_PROJECT=%s\nDOMAIN=%s\nTETHER_BUILD_CONTEXT=./releases/%s/%s\n' \
        "$project" "$domain" "${release_dir##*/}" "${source_dir##*/}" > "$release_dir/compose.env"
    cp "$source_dir/deploy/docker/compose.yaml" "$release_dir/compose.yaml"
    cp "$source_dir/deploy/docker/Caddyfile" "$release_dir/Caddyfile"
    WAKEWEAVE_BUILD_CONTEXT=$source_dir
    WAKEWEAVE_PROJECT=$project
    DOMAIN=$domain
    export WAKEWEAVE_BUILD_CONTEXT WAKEWEAVE_PROJECT DOMAIN
    docker compose -p "$project" --env-file "$release_dir/compose.env" -f "$release_dir/compose.yaml" build --pull app

    # 升级前留存原管理文件快照；若 compose up 失败自动回退旧配置，不破坏原安装目录。
    if [ "$upgrade" = true ]; then
        for cfg in "$env_file" "$compose_file" "$install_dir/Caddyfile" "$install_dir/source-path"; do
            [ -f "$cfg" ] && cp "$cfg" "$release_dir/$(basename "$cfg").bak" || :
        done
    fi
    # Compose 接管后保留源码及管理文件，后续可从安装目录重试启动。
    staging=false
    mv -f "$release_dir/compose.env" "$env_file"
    mv -f "$release_dir/compose.yaml" "$compose_file"
    mv -f "$release_dir/Caddyfile" "$install_dir/Caddyfile"
    printf '%s\n' "$source_dir" > "$release_dir/source-path"
    mv -f "$release_dir/source-path" "$install_dir/source-path"
    if [ -f "$release_dir/release.tar.gz" ]; then unlink "$release_dir/release.tar.gz"; fi
    if ! compose up -d --wait --wait-timeout 150; then
        if [ "$upgrade" = true ]; then
            for cfg in "$env_file" "$compose_file" "$install_dir/Caddyfile" "$install_dir/source-path"; do
                bak="$release_dir/$(basename "$cfg").bak"
                [ -f "$bak" ] && mv -f "$bak" "$cfg" || :
            done
        fi
        retry='docker compose --env-file .env -f compose.yaml'
        if [ -f "$install_dir/compose.agy.yaml" ]; then retry="$retry -f compose.agy.yaml"; fi
        if [ -f "$install_dir/compose.memory.yaml" ]; then
            retry="$retry --env-file .env.memory -f compose.memory.yaml"
        fi
        if [ -n "$domain" ]; then retry="$retry --profile https"; fi
        printf '%s\n' '请检查上方错误。若端口占用，释放冲突端口后进入原安装目录重试，保留 .env。' \
            'Check the error above. Resolve any port conflict, keep .env and retry in the installation directory.' \
            "$install_dir" "$retry up -d --wait --wait-timeout 150" >&2
        if [ "$upgrade" = false ]; then
            printf '%s\n' '首次安装重试成功后，在原目录用可信终端读取当前领取码，打开下方控制台。仅在码过期且未设口令时重启应用。' \
                'After a successful first-install retry, read the current code here in a trusted terminal and open the console below. Restart the app only if the code expired before password setup.' >&2
            (dry_run=true; compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"') >&2
            print_address >&2
        fi
        exit 1
    fi

    case $previous_source in
        "$install_dir"/releases/release.????????/source|"$install_dir"/releases/release.????????/checkout)
            if [ "$previous_source" != "$source_dir" ]; then
                find "${previous_source%/*}" -depth -delete || printf '%s\n' 'Could not remove the previous source directory. 旧源码目录清理失败。' >&2
            fi ;;
    esac
    if [ "$print_claim_code" = true ] || { [ -t 0 ] && [ -t 1 ]; }; then
        case $- in *x*) restore_trace=1; set +x ;; *) restore_trace= ;; esac
        current_code=$(compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"' 2>/dev/null || :)
        if [ -n "$current_code" ]; then
            printf 'Claim code / 当前领取码 %s\n' "$current_code"
        fi
        [ -z "$restore_trace" ] || set -x
    else
        printf '%s\n' 'If setup is pending, read the private code file from a trusted terminal. 如尚未领取，请在可信终端读取私有领取码文件。'
        (dry_run=true; run cd "$install_dir"; compose exec -T app sh -c 'cat "$AGENT_DEPLOY_ROOT/console/setup-code"')
    fi
    print_address
}

# 管道断流时，只有末尾的完整命令组才能调用安装主体。
{ main "$@"; }
