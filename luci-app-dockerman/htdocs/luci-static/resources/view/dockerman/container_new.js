'use strict';
'require form';
'require fs';
'require ui';
'require dockerman.common as dm2';

/*
Copyright 2026
Docker manager JS for Luci by Paul Donald <newtwen+github@gmail.com> 
Based on Docker Lua by lisaac <https://github.com/lisaac/luci-app-dockerman>
LICENSE: GPLv2.0
*/

/* API v1.52

POST /containers/create no longer supports configuring a container-wide MAC
address via the container's Config.MacAddress field. A container's MAC address
can now only be configured via endpoint settings when connecting to a network.

*/

/* ---- import of a "docker run" / "docker create" command line ---- */

/* split a command line into words: quotes, backslash escapes and line continuations like a shell */
function splitCommandLine(text) {
	const src = String(text || '').replace(/\\\r?\n/g, '');
	const words = [];
	let cur = '', started = false, quote = null, subst = false;

	for (let i = 0; i < src.length; i++) {
		const c = src[i];
		if (quote === "'") {
			if (c === "'") quote = null;
			else cur += c;
		} else if (quote === '"') {
			if (c === '"') {
				quote = null;
			} else if (c === '\\' && i + 1 < src.length && '"\\$`'.includes(src[i + 1])) {
				cur += src[++i];
			} else {
				if (c === '$' || c === '`') subst = true;
				cur += c;
			}
		} else if (c === "'" || c === '"') {
			quote = c;
			started = true;
		} else if (c === '\\') {
			if (i + 1 < src.length) {
				cur += src[++i];
				started = true;
			}
		} else if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
			if (started) {
				words.push(cur);
				cur = '';
				started = false;
			}
		} else {
			if (c === '$' || c === '`') subst = true;
			cur += c;
			started = true;
		}
	}
	if (quote)
		throw new Error(_('The command contains an unterminated quote.'));
	if (started)
		words.push(cur);
	return { words, subst };
}

/* words -> the single line the "Run command" / "Entrypoint" fields hold (double quotes group words) */
function quoteArgs(list) {
	return (Array.isArray(list) ? list : []).map(a => {
		a = String(a);
		return (a === '' || /[\s"]/.test(a)) ? '"' + a.replace(/"/g, '\\"') + '"' : a;
	}).join(' ');
}

/* --shm-size: a number with an optional unit, like the memory fields */
const SHM_PATTERN = /^\d+(\.\d+)?\s*[bkmgtp]?i?[bB]?$/i;

/* --ulimit name=soft[:hard] -> [{Name, Soft, Hard}]; entries that do not parse are returned in `bad` */
function parseUlimits(val) {
	const items = (Array.isArray(val) ? val : (val ? [val] : []))
		.filter(x => typeof x === 'string' && x.trim().length > 0)
		.map(x => x.trim());
	const list = [], bad = [];
	for (const item of items) {
		const m = item.match(/^([a-z]+)=(-?\d+)(?::(-?\d+))?$/);
		if (!m) {
			bad.push(item);
			continue;
		}
		const soft = parseInt(m[2], 10);
		list.push({ Name: m[1], Soft: soft, Hard: m[3] !== undefined ? parseInt(m[3], 10) : soft });
	}
	return { list, bad };
}

/* options of "docker run" that this form cannot express */
const RUN_FLAGS = new Set(['detach', 'interactive', 'tty', 'privileged', 'publish-all', 'rm', 'init',
	'read-only', 'oom-kill-disable', 'no-healthcheck', 'quiet', 'sig-proxy', 'disable-content-trust']);
const RUN_VALUE_OPTS = new Set(['add-host', 'annotation', 'attach', 'blkio-weight', 'blkio-weight-device',
	'cap-add', 'cap-drop', 'cgroup-parent', 'cgroupns', 'cidfile', 'cpu-count', 'cpu-percent', 'cpu-period',
	'cpu-quota', 'cpu-rt-period', 'cpu-rt-runtime', 'cpu-shares', 'cpus', 'cpuset-cpus', 'cpuset-mems',
	'detach-keys', 'device', 'device-cgroup-rule', 'device-read-bps', 'device-read-iops', 'device-write-bps',
	'device-write-iops', 'dns', 'dns-option', 'dns-search', 'domainname', 'entrypoint', 'env', 'env-file',
	'expose', 'gpus', 'group-add', 'health-cmd', 'health-interval', 'health-retries', 'health-start-interval',
	'health-start-period', 'health-timeout', 'hostname', 'ip', 'ip6', 'ipc', 'isolation', 'kernel-memory',
	'label', 'label-file', 'link', 'link-local-ip', 'log-driver', 'log-opt', 'mac-address', 'memory',
	'memory-reservation', 'memory-swap', 'memory-swappiness', 'mount', 'name', 'network', 'network-alias',
	'oom-score-adj', 'pid', 'pids-limit', 'platform', 'publish', 'pull', 'restart', 'runtime', 'security-opt',
	'shm-size', 'stop-signal', 'stop-timeout', 'storage-opt', 'sysctl', 'tmpfs', 'ulimit', 'user', 'userns',
	'uts', 'volume', 'volume-driver', 'volumes-from', 'workdir']);
const RUN_SHORT_FLAGS = { 'd': 'detach', 'i': 'interactive', 't': 'tty', 'P': 'publish-all', 'q': 'quiet' };
const RUN_SHORT_VALUES = { 'a': 'attach', 'c': 'cpu-shares', 'e': 'env', 'h': 'hostname', 'l': 'label',
	'm': 'memory', 'p': 'publish', 'u': 'user', 'v': 'volume', 'w': 'workdir' };

const MOUNT_OPTS_OK = new Set(['ro', 'rw', 'private', 'rprivate', 'shared', 'rshared', 'slave', 'rslave', 'nocopy']);

/* expand "8000-8002" or "80" into a list of port numbers, null when invalid */
function expandPortRange(spec) {
	const m = String(spec).match(/^(\d+)(?:-(\d+))?$/);
	if (!m) return null;
	const a = parseInt(m[1], 10), b = m[2] ? parseInt(m[2], 10) : a;
	if (b < a || b - a > 255) return null;
	const out = [];
	for (let p = a; p <= b; p++) out.push(p);
	return out;
}

/* -p value -> entries the "Exposed Ports" field understands; unsupported forms land in `skipped` */
function parsePublishSpec(value) {
	const result = { entries: [], skipped: null };
	let spec = String(value);
	let proto = '';
	const pm = spec.match(/^(.*)\/(tcp|udp|sctp)$/);
	if (pm) {
		spec = pm[1];
		proto = pm[2];
	}

	let ip = '', rest = spec;
	if (rest.startsWith('[')) {
		const close = rest.indexOf(']');
		if (close < 0 || rest[close + 1] !== ':') {
			result.skipped = _('invalid port mapping');
			return result;
		}
		ip = rest.slice(1, close);
		rest = rest.slice(close + 2);
	}

	const parts = rest.split(':');
	let hostSpec, contSpec;
	if (ip) {
		if (parts.length !== 2) {
			result.skipped = _('invalid port mapping');
			return result;
		}
		[hostSpec, contSpec] = parts;
	} else if (parts.length === 1) {
		result.skipped = _('no host port given (a random port cannot be set here, use -P or give a host port)');
		return result;
	} else if (parts.length === 2) {
		[hostSpec, contSpec] = parts;
	} else if (parts.length === 3) {
		ip = parts[0];
		[hostSpec, contSpec] = [parts[1], parts[2]];
	} else {
		result.skipped = _('invalid port mapping');
		return result;
	}

	if (!hostSpec) {
		result.skipped = _('no host port given (a random port cannot be set here, use -P or give a host port)');
		return result;
	}

	const hosts = expandPortRange(hostSpec), conts = expandPortRange(contSpec);
	if (!hosts || !conts || hosts.length !== conts.length) {
		result.skipped = _('unsupported port range');
		return result;
	}

	for (let i = 0; i < hosts.length; i++) {
		let entry = ip ? (ip.includes(':') ? `[${ip}]` : ip) + ':' : '';
		entry += `${hosts[i]}:${conts[i]}`;
		if (proto)
			entry += `/${proto}`;
		result.entries.push(entry);
	}
	return result;
}

/**
 * Turn a "docker run" / "docker create" command line into the values of the
 * container form.
 * @param {string} text - the pasted command
 * @param {Object} ctx - { networks: [names], rwxToMode, parseMemory }
 * @returns {{values: Object, ignored: string[], notes: string[]}}
 */
function parseDockerRunCommand(text, ctx) {
	const { words, subst } = splitCommandLine(text);
	let i = 0;

	while (i < words.length && (words[i] === 'sudo' || words[i] === '$' || words[i] === '>'))
		i++;
	if (words[i] !== 'docker')
		throw new Error(_('This is not a "docker run" or "docker create" command.'));
	i++;
	if (words[i] === 'container')
		i++;
	if (words[i] !== 'run' && words[i] !== 'create')
		throw new Error(_('This is not a "docker run" or "docker create" command.'));
	i++;

	const v = {
		name: '', interactive: 0, tty: 0, image: '', pull: 0, privileged: 0, restart_policy: 'no',
		network: '', network_aliases: [], ipv4: '', ipv6: '', link: [], dns: [], user: '', env: [],
		volume: [], publish: [], command: '', hostname: '', publish_all: 0, device: [], tmpfs: [],
		sysctl: [], cap_add: [], cpus: '', cpu_period: '', cpu_quota: '', cpu_shares: '', memory: '',
		memory_reservation: 0, blkio_weight: '', log_opt: [], log_driver: '',
		entrypoint: '', workdir: '', label: [], add_host: [], cap_drop: [], security_opt: [], auto_remove: 0,
		cgroupns: '', pid: '', shm_size: '', ulimit: [], mac_address: '', init: 0, read_only: 0
	};
	const ignored = [];
	const notes = [];
	const droppedMountOpts = new Set();

	const addMount = (source, target, opts) => {
		const kept = [];
		for (const o of String(opts || '').split(',').map(x => x.trim()).filter(Boolean)) {
			if (MOUNT_OPTS_OK.has(o) || o.startsWith('size=') || o.startsWith('mode='))
				kept.push(o);
			else
				droppedMountOpts.add(o);
		}
		if (/[$`]/.test(source)) {
			notes.push(_('Mount source "%s" contains a shell variable or substitution and was skipped.').format(source));
			return;
		}
		if (source !== '@tmpfs' && !source.startsWith('/') && /^[.~]/.test(source)) {
			notes.push(_('Relative host path "%s" was skipped: use an absolute path.').format(source));
			return;
		}
		v.volume.push(`${source}:${target}` + (kept.length ? ':' + kept.join(',') : ''));
	};

	const volumeOpt = (val) => {
		const parts = val.split(':');
		if (parts.length < 2 || !parts[0] || !parts[1]) {
			ignored.push(`-v ${val}`);
			notes.push(_('Anonymous volume "%s" was skipped: give it a name or a host path.').format(val));
			return;
		}
		addMount(parts[0], parts[1], parts.slice(2).join(':'));
	};

	const mountOpt = (val) => {
		const kv = {};
		for (const part of val.split(',')) {
			const eq = part.indexOf('=');
			const key = (eq < 0 ? part : part.slice(0, eq)).trim();
			kv[key] = eq < 0 ? true : part.slice(eq + 1).trim();
		}
		const type = kv.type || 'volume';
		const source = kv.source || kv.src || '';
		const target = kv.target || kv.destination || kv.dst || '';
		const ro = kv.readonly === true || kv.ro === true || kv.readonly === 'true' || kv.readonly === '1' || kv.ro === 'true';
		const opts = [];
		if (ro) opts.push('ro');
		if (type === 'bind') {
			if (kv['bind-propagation']) opts.push(kv['bind-propagation']);
			if (!source || !target) { ignored.push(`--mount ${val}`); return; }
			addMount(source, target, opts.join(','));
		} else if (type === 'volume') {
			if (kv['volume-nocopy'] === true || kv['volume-nocopy'] === 'true') opts.push('nocopy');
			if (!source || !target) {
				ignored.push(`--mount ${val}`);
				notes.push(_('Anonymous volume "%s" was skipped: give it a name or a host path.').format(val));
				return;
			}
			addMount(source, target, opts.join(','));
		} else if (type === 'tmpfs') {
			if (!target) { ignored.push(`--mount ${val}`); return; }
			if (kv['tmpfs-size'] && kv['tmpfs-size'] !== true)
				opts.push('size=' + (ctx.parseMemory(String(kv['tmpfs-size'])) || kv['tmpfs-size']));
			if (kv['tmpfs-mode'] && kv['tmpfs-mode'] !== true) {
				const mode = ctx.rwxToMode(String(kv['tmpfs-mode']));
				if (mode !== undefined) opts.push('mode=' + mode);
			}
			addMount('@tmpfs', target, opts.join(','));
		} else {
			ignored.push(`--mount ${val}`);
		}
	};

	const handle = (opt, val) => {
		switch (opt) {
		case 'name': v.name = val; break;
		case 'interactive': v.interactive = val === 'false' ? 0 : 1; break;
		case 'tty': v.tty = val === 'false' ? 0 : 1; break;
		case 'privileged': v.privileged = val === 'false' ? 0 : 1; break;
		case 'publish-all': v.publish_all = val === 'false' ? 0 : 1; break;
		case 'detach': case 'quiet': case 'sig-proxy': case 'disable-content-trust': break;
		case 'rm': v.auto_remove = val === 'false' ? 0 : 1; break;
		case 'init': v.init = val === 'false' ? 0 : 1; break;
		case 'read-only': v.read_only = val === 'false' ? 0 : 1; break;
		case 'oom-kill-disable': case 'no-healthcheck':
			ignored.push(`--${opt}`); break;
		case 'pull': if (val === 'always') v.pull = 1; break;
		case 'restart': {
			const [policy, retries] = String(val).split(':');
			if (['no', 'always', 'unless-stopped', 'on-failure'].includes(policy)) {
				v.restart_policy = policy;
				if (retries) notes.push(_('The retry count of the restart policy was dropped.'));
			} else {
				notes.push(_('Unknown restart policy "%s" was ignored.').format(val));
			}
			break;
		}
		case 'network':
			if (String(val).startsWith('container:')) {
				ignored.push(`--network ${val}`);
				notes.push(_('Sharing the network of another container is not supported by this form.'));
			} else if (val === 'default') {
				v.network = 'bridge';
			} else {
				v.network = val;
			}
			break;
		case 'network-alias': v.network_aliases.push(val); break;
		case 'ip': v.ipv4 = val; break;
		case 'ip6': v.ipv6 = val; break;
		case 'link': v.link.push(val); break;
		case 'dns': v.dns.push(val); break;
		case 'user': v.user = val; break;
		case 'env':
			if (val.includes('=')) v.env.push(val);
			else notes.push(_('Variable "%s" has no value and was skipped.').format(val));
			break;
		case 'volume': volumeOpt(val); break;
		case 'mount': mountOpt(val); break;
		case 'publish': {
			const r = parsePublishSpec(val);
			if (r.skipped) {
				ignored.push(`-p ${val}`);
				notes.push(_('Port mapping "%s" was skipped: %s.').format(val, r.skipped));
			} else {
				v.publish.push(...r.entries);
			}
			break;
		}
		case 'hostname': v.hostname = val; break;
		case 'device': v.device.push(val); break;
		case 'tmpfs': v.tmpfs.push(val); break;
		case 'sysctl': v.sysctl.push(val); break;
		case 'cap-add': v.cap_add.push(val); break;
		case 'cap-drop': v.cap_drop.push(val); break;
		case 'shm-size': v.shm_size = val; break;
		case 'ulimit': v.ulimit.push(val); break;
		case 'mac-address': v.mac_address = val; break;
		case 'cgroupns':
			if (val === 'host' || val === 'private') {
				v.cgroupns = val;
			} else {
				ignored.push(`--cgroupns ${val}`);
				notes.push(_('Cgroup namespace mode "%s" is not supported by this form.').format(val));
			}
			break;
		case 'pid':
			if (val === 'host') {
				v.pid = 'host';
			} else {
				ignored.push(`--pid ${val}`);
				notes.push(_('PID namespace mode "%s" is not supported by this form: only "host" is.').format(val));
			}
			break;
		case 'entrypoint': v.entrypoint = val; break;
		case 'workdir': v.workdir = val; break;
		case 'label': v.label.push(String(val).includes('=') ? val : val + '='); break;
		case 'add-host': {
			/* newer docker also accepts host=ip; the API wants host:ip */
			const eq = String(val).match(/^([^:=]+)=(.+)$/);
			v.add_host.push(eq ? `${eq[1]}:${eq[2]}` : val);
			break;
		}
		case 'security-opt': {
			const so = String(val);
			if (/^seccomp[=:](?!unconfined$)/.test(so)) {
				/* the cli reads the profile file; the browser cannot */
				ignored.push(`--security-opt ${val}`);
				notes.push(_('A seccomp profile file cannot be read here: "%s" was skipped.').format(val));
			} else {
				v.security_opt.push(so.replace(/^label=/, 'label:'));
			}
			break;
		}
		case 'cpus': v.cpus = val; break;
		case 'cpu-period': v.cpu_period = val; break;
		case 'cpu-quota': v.cpu_quota = val; break;
		case 'cpu-shares': v.cpu_shares = val; break;
		case 'memory': v.memory = val; break;
		case 'memory-reservation': v.memory_reservation = ctx.parseMemory(String(val)) || 0; break;
		case 'blkio-weight': v.blkio_weight = val; break;
		case 'log-driver':
			if (['local', 'json-file', 'syslog', 'none'].includes(val)) v.log_driver = val;
			else notes.push(_('Log driver "%s" is not available in this form and was ignored.').format(val));
			break;
		case 'log-opt': v.log_opt.push(val); break;
		default:
			ignored.push(val === true ? `--${opt}` : `--${opt} ${val}`);
		}
	};

	/* options, then the image, then the command */
	let sawImage = false;
	while (i < words.length) {
		const w = words[i];
		if (w === '--') { i++; break; }
		if (w.length < 2 || w[0] !== '-') break;

		if (w.startsWith('--')) {
			const eq = w.indexOf('=');
			let opt = (eq < 0 ? w.slice(2) : w.slice(2, eq));
			if (opt === 'net') opt = 'network';
			i++;
			if (eq >= 0) {
				handle(opt, w.slice(eq + 1));
			} else if (RUN_VALUE_OPTS.has(opt)) {
				if (i >= words.length) throw new Error(_('Option --%s needs a value.').format(opt));
				handle(opt, words[i++]);
			} else if (RUN_FLAGS.has(opt)) {
				handle(opt, true);
			} else {
				notes.push(_('Unknown option --%s was ignored.').format(opt));
			}
		} else {
			/* short options, possibly combined: -itd, -p8080:80, -e FOO=bar */
			i++;
			for (let k = 1; k < w.length; k++) {
				const c = w[k];
				if (RUN_SHORT_FLAGS[c]) {
					handle(RUN_SHORT_FLAGS[c], true);
				} else if (RUN_SHORT_VALUES[c]) {
					let val = w.slice(k + 1);
					if (val.startsWith('=')) val = val.slice(1);
					if (!val) {
						if (i >= words.length) throw new Error(_('Option -%s needs a value.').format(c));
						val = words[i++];
					}
					handle(RUN_SHORT_VALUES[c], val);
					break;
				} else {
					notes.push(_('Unknown option -%s was ignored.').format(c));
				}
			}
		}
	}

	if (i < words.length) {
		v.image = words[i++];
		sawImage = true;
	}
	if (!sawImage || !v.image)
		throw new Error(_('No image was found in the command.'));

	if (v.entrypoint)
		v.entrypoint = quoteArgs([v.entrypoint]);

	const tail = words.slice(i);
	let quoteLoss = false;
	v.command = tail.map(a => {
		if (a === '' || /[\s"]/.test(a)) {
			if (a.includes('"')) quoteLoss = true;
			return '"' + a.replace(/"/g, '\\"') + '"';
		}
		return a;
	}).join(' ');
	if (quoteLoss)
		notes.push(_('The command contains double quotes that this form cannot represent exactly. Please check the "Run command" field.'));

	/* network */
	const nets = new Set(ctx.networks || []);
	if (v.network && !nets.has(v.network)) {
		notes.push(_('Network "%s" does not exist on this host and was not selected.').format(v.network));
		v.network = '';
	}
	if (!v.network)
		v.network = nets.has('bridge') ? 'bridge' : '';
	if ((v.ipv4 || v.ipv6 || v.network_aliases.length) && ['bridge', 'host', 'none', ''].includes(v.network))
		notes.push(_('IP addresses and aliases only work with user-defined networks.'));
	v.network_aliases = v.network_aliases.join(',');

	if (!v.name)
		notes.push(_('The command has no --name: please enter a container name.'));
	if (subst)
		notes.push(_('The command contains shell variables or substitutions ($VAR, $(...)). They are not expanded: please check the values.'));
	if (droppedMountOpts.size)
		notes.push(_('Mount options that this form does not offer were dropped: %s.').format([...droppedMountOpts].join(', ')));

	return { values: v, ignored, notes };
}

return dm2.dv.extend({
	load() {
		const requestPath = L.env.requestpath;
		const duplicateId = requestPath[requestPath.length-1];
		const isDuplicate = requestPath[requestPath.length-2] === 'duplicate' && duplicateId;

		const promises = [
			dm2.image_list().then(images => {
				return images.body || [];
			}),
			dm2.network_list().then(networks => {
				return networks.body || [];
			}),
			dm2.volume_list().then(volumes => {
				return volumes.body?.Volumes || [];
			}),
			dm2.docker_info().then(info => {
				const numcpus = info.body?.NCPU || 1.0;
				const memory = info.body?.MemTotal || 2**10;
				return {numcpus: numcpus, memory: memory};
			}),
		];

		if (isDuplicate) {
			promises.push(
				dm2.container_inspect({ id: duplicateId }).then(container => {
					this.duplicateContainer = container.body || {};
					this.isDuplicate = true;
					/* the image's own entrypoint / workdir / labels must not end up pinned in the copy */
					return dm2.image_inspect({ id: this.duplicateContainer.Image })
						.then(res => { this.duplicateImageConfig = (res?.code === 200 && res.body?.Config) || {}; })
						.catch(() => { this.duplicateImageConfig = {}; });
				})
			);
		}

		return Promise.all(promises);
	},

	render([image_list, network_list, volume_list, cpus_mem]) {
		this.volumes = volume_list;
		const view = this; // Capture the view context

		// Load duplicate container config if available
		let containerData = {container: {}};
		let pageTitle = _('Create new docker container');

		if (this.isDuplicate && this.duplicateContainer) {
			pageTitle = _('Duplicate/Edit Container: %s').format(this.duplicateContainer.Name?.substring(1) || '');
			const resolveImageId = (imageRef) => {
				if (!imageRef) return null;
				const match = (image_list || []).find(img => img.Id === imageRef || (Array.isArray(img.RepoTags) && img.RepoTags.includes(imageRef)));
				return match?.RepoTags?.[0] || null;
			};
			const c = this.duplicateContainer;
			const hostConfig = c.HostConfig || {};
			const resolvedImage = resolveImageId(c.Image) || resolveImageId(c.Config?.Image) || c.Image || c.Config?.Image || '';
			const builtInNetworks = new Set(['none', 'bridge', 'host']);
			// Object.entries returns [[name, obj], ...] — pick the first network
			const [[firstName, firstNet] = []] = Object.entries(c.NetworkSettings?.Networks || {});

			containerData.container = {
				name: c.Name?.substring(1) || '',
				interactive: c.Config?.AttachStdin ? 1 : 0,
				tty: c.Config?.Tty ? 1 : 0,
				image: resolvedImage,
				privileged: hostConfig.Privileged ? 1 : 0,
				restart_policy: hostConfig.RestartPolicy?.Name || 'unless-stopped',
				network: firstName || '',
				network_aliases: (() => {
					if (!firstName || builtInNetworks.has(firstName)) return '';
					return (firstNet?.Aliases || []).join(', ');
				})(),
				ipv4: (() => {
					if (!firstName || builtInNetworks.has(firstName)) return '';
					return firstNet?.IPAddress || '';
				})(),
				ipv6: (() => {
					if (!firstName || builtInNetworks.has(firstName)) return '';
					return firstNet?.GlobalIPv6Address || '';
				})(),
				ipv6_lla: (() => {
					if (!firstName || builtInNetworks.has(firstName)) return '';
					return firstNet?.LinkLocalIPv6Address || '';
				})(),
				link: hostConfig.Links || [],
				dns: hostConfig.Dns || [],
				user: c.Config?.User || '',
				env: c.Config?.Env || [],
				volume: (hostConfig.Mounts || c.Mounts || []).map(m => {
					let source;
					const destination = m.Destination || m.Target || '';
					let opts = '';
					if (m.Type === 'image') {
						source = '@image';
						if (m.ImageOptions && m.ImageOptions.Subpath)
							opts = 'subpath=' + m.ImageOptions.Subpath;
					} else if (m.Type === 'tmpfs') {
						source = '@tmpfs';
						const tmpOpts = [];
						if (m.TmpfsOptions) {
							if (m.TmpfsOptions.SizeBytes) tmpOpts.push('size=' + m.TmpfsOptions.SizeBytes);
							if (m.TmpfsOptions.Mode) tmpOpts.push('mode=' + m.TmpfsOptions.Mode);
							if (Array.isArray(m.TmpfsOptions.Options)) {
								for (const o of m.TmpfsOptions.Options) {
									if (Array.isArray(o) && o.length === 2) tmpOpts.push(`${o[0]}=${o[1]}`);
									else if (Array.isArray(o) && o.length === 1) tmpOpts.push(o[0]);
								}
							}
						}
						opts = tmpOpts.join(',');
					} else if (m.Type === 'volume') {
						source = m.Source || '';
						// opts = m.Mode || '';
					} else {
						source = m.Source || '';
						opts = m.Mode || '';
					}
					return source + ':' + destination + (opts ? ':' + opts : '');
				}),
				publish: (() => {
					const ports = [];
					for (const [containerPort, bindings] of Object.entries(hostConfig.PortBindings || {})) {
						if (Array.isArray(bindings) && bindings.length > 0) {
							for (const b of bindings) {
								if (!b?.HostPort) continue;
								const ip = (b.HostIp && b.HostIp !== '0.0.0.0' && b.HostIp !== '::') ? b.HostIp : '';
								ports.push((ip ? ip + ':' : '') + b.HostPort + ':' + containerPort);
							}
						}
					}
					return ports;
				})(),
				command: c.Config?.Cmd ? c.Config?.Cmd.map(arg => {
					if (arg.includes(' ') || arg.includes('"') || arg.includes("'")) {
						return '"' + arg.replace(/"/g, '\\"') + '"';
					}
					return arg;
				}).join(' ') : '',
				hostname: c.Config?.Hostname || '',
				publish_all: hostConfig.PublishAllPorts ? 1 : 0,
				device: (hostConfig.Devices || []).map(d => d.PathOnHost + ':' + d.PathInContainer + (d.CgroupPermissions ? ':' + d.CgroupPermissions : '')),
				tmpfs: (() => {
					const list = [];
					if (hostConfig.Tmpfs && typeof hostConfig.Tmpfs === 'object') {
						for (const [path, opts] of Object.entries(hostConfig.Tmpfs)) {
							list.push(path + (opts ? ':' + opts : ''));
						}
					}
					return list;
				})(),
				sysctl: (() => {
					const list = [];
					if (hostConfig.Sysctls && typeof hostConfig.Sysctls === 'object') {
						for (const [key, value] of Object.entries(hostConfig.Sysctls)) {
							list.push(key + ':' + value);
						}
					}
					return list;
				})(),
				cap_add: hostConfig.CapAdd || [],
				cap_drop: hostConfig.CapDrop || [],
				security_opt: hostConfig.SecurityOpt || [],
				add_host: hostConfig.ExtraHosts || [],
				auto_remove: hostConfig.AutoRemove ? 1 : 0,
				cgroupns: hostConfig.CgroupnsMode === 'host' ? 'host' : '',
				pid: hostConfig.PidMode === 'host' ? 'host' : '',
				init: hostConfig.Init === true ? 1 : 0,
				read_only: hostConfig.ReadonlyRootfs === true ? 1 : 0,
				ulimit: (hostConfig.Ulimits || []).map(u => `${u.Name}=${u.Soft}:${u.Hard}`),
				shm_size: (() => {
					const bytes = hostConfig.ShmSize;
					if (!bytes || bytes === 67108864) return ''; // 64 MiB is docker's default
					for (const [unit, mult] of [['g', 2 ** 30], ['m', 2 ** 20], ['k', 2 ** 10]])
						if (bytes % mult === 0) return `${bytes / mult}${unit}`;
					return String(bytes);
				})(),
				entrypoint: (() => {
					const img = this.duplicateImageConfig || {};
					const ep = c.Config?.Entrypoint;
					if (!Array.isArray(ep) || JSON.stringify(ep) === JSON.stringify(img.Entrypoint ?? null)) return '';
					return quoteArgs(ep);
				})(),
				workdir: (() => {
					const img = this.duplicateImageConfig || {};
					return (c.Config?.WorkingDir && c.Config.WorkingDir !== (img.WorkingDir || '')) ? c.Config.WorkingDir : '';
				})(),
				label: (() => {
					const img = this.duplicateImageConfig?.Labels || {};
					return Object.entries(c.Config?.Labels || {})
						.filter(([k, val]) => img[k] !== val)
						.map(([k, val]) => `${k}=${val}`);
				})(),
				cpus: hostConfig.NanoCPUs ? (hostConfig.NanoCPUs / (10 ** 9)).toFixed(3) : '',
				cpu_shares: hostConfig.CpuShares || '',
				cpu_period: hostConfig.CpuPeriod || '',
				cpu_quota: hostConfig.CpuQuota || '',
				memory: hostConfig.Memory || '',
				memory_reservation: hostConfig.MemoryReservation || '',
				blkio_weight: hostConfig.BlkioWeight || '',
				log_opt: (() => {
					const list = [];
					const logConfig = hostConfig.LogConfig?.Config;
					if (logConfig && typeof logConfig === 'object') {
						for (const [key, value] of Object.entries(logConfig)) {
							list.push(key + '=' + value);
						}
					}
					return list;
				})(),
				log_driver: hostConfig.LogConfig?.Type || '',
			};

			/* options under "Advanced" are ignored on save while it is off: switch it on if the copy needs any */
			const adv = containerData.container;
			const advancedKeys = ['hostname', 'publish_all', 'device', 'tmpfs', 'sysctl', 'cap_add', 'cap_drop', 'security_opt',
				'add_host', 'auto_remove', 'cgroupns', 'pid', 'shm_size', 'ulimit', 'mac_address', 'init', 'read_only', 'entrypoint', 'workdir', 'label', 'cpus', 'cpu_period', 'cpu_quota', 'cpu_shares',
				'memory', 'memory_reservation', 'blkio_weight', 'log_opt', 'log_driver'];
			const hasValue = (val) => Array.isArray(val) ? val.length > 0 : (val !== '' && val != null && val !== 0 && val !== '0');
			adv.advanced = advancedKeys.some(k => hasValue(adv[k])) ? 1 : 0;
		}

		// stuff JSONMap with container config
		const m = new form.JSONMap(containerData, _('Docker - Containers'));
		m.submit = true;
		m.reset = true;

		let s = m.section(form.NamedSection, 'container', pageTitle);
		s.anonymous = true;
		s.nodescriptions = true;
		s.addremove = false;

		let o;

		o = s.option(form.DummyValue, '_import', _('Parse CLI'));
		o.rmempty = true;
		o.cfgvalue = () => E('button', {
			'class': 'cbi-button cbi-button-action',
			'click': ui.createHandlerFn(view, () => view.showImportDialog(network_list))
		}, [_('docker run command')]);

		o = s.option(form.Value, 'name', _('Container Name'),
			_('Name of the container that can be selected during container creation'));
		o.rmempty = true;

		o = s.option(form.Flag, 'interactive', _('Interactive (-i)'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;

		o = s.option(form.Flag, 'tty', _('TTY (-t)'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;

		o = s.option(form.Value, 'image', _('Docker Image'));
		o.rmempty = true;
		for (const image of image_list) {
			if (image?.RepoTags?.[0])
				o.value(image.RepoTags[0], image.RepoTags[0]);
		}

		o = s.option(form.Flag, 'pull', _('Always pull image first'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;

		o = s.option(form.Flag, 'privileged', _('Privileged'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;

		o = s.option(form.ListValue, 'restart_policy', _('Restart Policy'));
		o.rmempty = false;
		o.default = 'unless-stopped';
		o.value('no', _('No'));
		o.value('unless-stopped', _('Unless stopped'));
		o.value('always', _('Always'));
		o.value('on-failure', _('On failure'));

		o = s.option(form.ListValue, 'network', _('Networks'));
		o.rmempty = false;
		this.buildNetworkListValues(network_list, o);
		// only used when there is no value yet: a duplicate keeps its own network
		if (Array.isArray(network_list) && network_list.some(n => n?.Name === 'bridge'))
			o.default = 'bridge';

		function not_with_a_docker_net(section_id, value) {
			if (!value || value === "") return true;
			const builtInNetworks = new Set(['none', 'bridge', 'host']);
			let dnet = this.section.getOption('network').getUIElement(section_id).getValue();
			const disallowed = builtInNetworks.has(dnet);
			if (disallowed) return _('Only for user-defined networks');
			return true;
		};

		o = s.option(form.Value, 'ipv4', _('IPv4 Address'));
		o.rmempty = true;
		o.datatype = 'ip4addr';
		o.validate = not_with_a_docker_net;

		o = s.option(form.Value, 'ipv6', _('IPv6 Address'));
		o.rmempty = true;
		o.datatype = 'ip6addr';
		o.validate = not_with_a_docker_net;

		o = s.option(form.Value, 'ipv6_lla', _('IPv6 Link-Local Address'));
		o.rmempty = true;
		o.datatype = 'ip6ll';
		o.validate = not_with_a_docker_net;

		o = s.option(form.Value, 'network_aliases', _('Network Aliases'));
		o.rmempty = true;
		o.placeholder = 'database,db (CSV)';
		o.validate = not_with_a_docker_net;

		o = s.option(form.DynamicList, 'link', _('Links with other containers'));
		o.rmempty = true;
		o.placeholder='container_name:alias';

		o = s.option(form.DynamicList, 'dns', _('Set custom DNS servers'));
		o.rmempty = true;
		o.placeholder='8.8.8.8';

		o = s.option(form.Value, 'user', _('User(-u)'),
			_('The user that commands are run as inside the container. (format: name|uid[:group|gid])'));
		o.rmempty = true;
		o.placeholder='1000:1000';

		o = s.option(form.DynamicList, 'env', _('Environmental Variable(-e)'),
			_('Set environment variables inside the container'));
		o.rmempty = true;
		o.placeholder='TZ=Europe/Paris';

		o = s.option(form.DummyValue, 'volume', _('Mount(--mount)'),
			_('Bind mount a volume'));
		o.rmempty = true;
		o.cfgvalue = () => {
			const c_volumes = view.map.data.get('json', 'container', 'volume') || [];

			const showVolumeModal = (index, initialEntry) => {
				let typeSelect, bindPicker, bindSourceField, volumeNameInput, volumeSourceField, pathInput, pathField, optionsDropdown, optionsField, subpathInput;
				let tmpfsSizeInput, tmpfsModeInput, tmpfsOptsInput, tmpfsSizeField, tmpfsModeField, tmpfsOptsField;
				const isEdit = index !== null;
				const modalTitle = isEdit ? _('Edit Mount') : _('Add Mount');

					// Parse existing entry if editing and infer type from volumes list, image, or tmpfs
					let initialType = 'bind', initialSource = '', initialPath = '', initialOptions = '';
					if (isEdit && initialEntry) {
						const parts = (typeof initialEntry === 'string' ? initialEntry : '').split(':');
						initialSource = parts[0] || '';
						initialPath = parts[1] || '';
						initialOptions = parts[2] || '';
						// Infer type: tmpfs, volume, image, else bind
						const isTmpfs = (initialSource === '@tmpfs');
						const isVolume = (volume_list || []).some(v => v.Name === initialSource || v.Id === initialSource)
							|| (!!initialSource && !initialSource.startsWith('/') && !initialSource.startsWith('@'));
						const isImage = (initialSource === '@image');
						initialType = isTmpfs ? 'tmpfs' : (isVolume ? 'volume' : (isImage ? 'image' : 'bind'));
				}

				const existingOptions = (typeof initialOptions === 'string' ? initialOptions : '').split(',').map(o => o.trim()).filter(Boolean);

				// Type-specific options for dropdowns
				const bindOptions = {
					'ro': _('Read-only (ro)'),
					'rw': _('Read-write (rw)'),
					'private': _('Propagation: private'),
					'rprivate': _('Propagation: rprivate'),
					'shared': _('Propagation: shared'),
					'rshared': _('Propagation: rshared'),
					'slave': _('Propagation: slave'),
					'rslave': _('Propagation: rslave')
				};

				const volumeOptions = {
					// 'ro': _('Read-only (ro)'),
					// 'rw': _('Read-write (rw)'),
					'nocopy': _('No copy (nocopy)')
				};

				const getOptionsForType = (type) => type === 'bind' ? bindOptions : volumeOptions;

				const namesListId = 'volname-list-' + Math.random().toString(36).substr(2, 9);

				// Create dropdown for options - updates based on type
				optionsDropdown = new ui.Dropdown(existingOptions, getOptionsForType(initialType), {
					id: 'mount-options-' + Math.random().toString(36).substr(2, 9),
					multiple: true,
					optional: true,
					display_items: 2,
					placeholder: _('Select options...')
				});

				const createField = (label, input) => {
					return E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, label),
						E('div', { 'class': 'cbi-value-field' }, Array.isArray(input) ? input : [input])
					]);
				};

				// Type select
				const typeOptions = [
					E('option', { value: 'bind' }, _('Bind (host directory)')),
					E('option', { value: 'volume' }, _('Volume (named)')),
					E('option', { value: 'image' }, _('Image (from image)')),
					E('option', { value: 'tmpfs' }, _('Tmpfs'))
				];
				typeSelect = E('select', { 'class': 'cbi-input-select' }, typeOptions);
				typeSelect.value = initialType;

				// Bind directory picker using ui.FileUpload
				bindPicker = new ui.FileUpload(initialType === 'bind' ? initialSource : '', {
					browser: false,
					directory_select: true,
					directory_create: false,
					enable_upload: false,
					enable_remove: false,
					enable_download: false,
					root_directory: '/',
					show_hidden: true
				});

				// Volume name input with datalist
				volumeNameInput = E('input', {
					'type': 'text',
					'class': 'cbi-input-text',
					'placeholder': _('Enter volume name or pick existing'),
					'list': namesListId,
					'value': initialType === 'volume' ? initialSource : ''
				});
				volumeSourceField = createField(_('Volume Name'), [
					E('div', { 'style': 'position: relative;' }, [
						volumeNameInput,
						E('span', { 'style': 'pointer-events: none;' }, '▼')
					]),
					E('datalist', { 'id': namesListId }, [
						...volume_list.map(vol => E('option', { 'value': vol.Name }, vol.Name))
					])
				]);

				// Tmpfs inputs - pre-populate if editing
				let tmpfsSizeVal = '', tmpfsModeVal = '', tmpfsOptsVal = '';
				if (initialType === 'tmpfs' && existingOptions.length) {
					const rest = [];
					existingOptions.forEach(o => {
						if (o.startsWith('size=')) tmpfsSizeVal = o.slice('size='.length);
						else if (o.startsWith('mode=')) tmpfsModeVal = view.modeToRwx(o.slice('mode='.length));
						else rest.push(o);
					});
					tmpfsOptsVal = rest.join(',');
				}

				tmpfsSizeField = createField(_('Size'),
					tmpfsSizeInput = E('input', {
						'class': 'cbi-input-text',
						'placeholder': '128m',
						'value': tmpfsSizeVal
					})
				);
				tmpfsModeField = createField(_('Mode'),
					tmpfsModeInput = E('input', {
						'class': 'cbi-input-text',
						'placeholder': 'rwxr-xr-x or 1770',
						'value': tmpfsModeVal
					})
				);
				tmpfsOptsField = createField(_('tmpfs Options'),
					tmpfsOptsInput = E('input', {
						'type': 'text',
						'class': 'cbi-input-text',
						'placeholder': 'nr_blocks=blocks,...',
						'value': tmpfsOptsVal
					})
				);

				// Render bindPicker and show modal
				Promise.resolve(bindPicker.render()).then(bindPickerNode => {
					bindSourceField = createField(_('Host Directory'), bindPickerNode);

					const updateOptions = (selectedType) => {
						optionsField.querySelector('.cbi-value-field').innerHTML = '';
						if (selectedType === 'image') {
							// For image mounts, show a Subpath text input (only option)
							subpathInput = E('input', {
								'type': 'text',
								'class': 'cbi-input-text',
								'placeholder': _('/path/in/image'),
								'value': (initialType === 'image' && existingOptions.find(o => o.startsWith('subpath='))) ? existingOptions.find(o => o.startsWith('subpath=')).slice('subpath='.length) : ''
							});
							optionsField.querySelector('.cbi-value-title').textContent = _('Subpath');
							optionsField.querySelector('.cbi-value-field').appendChild(subpathInput);
						} else if (selectedType === 'tmpfs') {
							// Tmpfs fields are shown as main fields, hide options field
							optionsField.style.display = 'none';
						} else {
							optionsField.querySelector('.cbi-value-title').textContent = _('Options');
							// Recreate dropdown with new options
							const currentValue = optionsDropdown.getValue();
							optionsDropdown = new ui.Dropdown(currentValue, getOptionsForType(selectedType), {
								id: 'mount-options-' + Math.random().toString(36).substr(2, 9),
								multiple: true,
								optional: true,
								display_items: 2,
								placeholder: _('Select options...')
							});
							optionsField.querySelector('.cbi-value-field').appendChild(optionsDropdown.render());
							optionsField.style.display = '';
						}
					};

					const toggleSources = () => {
						const isBind = typeSelect.value === 'bind';
						const isVolume = typeSelect.value === 'volume';
						const isImage = typeSelect.value === 'image';
						const isTmpfs = typeSelect.value === 'tmpfs';
						bindSourceField.style.display = isBind ? '' : 'none';
						volumeSourceField.style.display = isVolume ? '' : 'none';
						pathField.style.display = isImage ? 'none' : '';
						tmpfsSizeField.style.display = isTmpfs ? '' : 'none';
						tmpfsModeField.style.display = isTmpfs ? '' : 'none';
						tmpfsOptsField.style.display = isTmpfs ? '' : 'none';
						updateOptions(typeSelect.value);
					};

					optionsField = createField(_('Options'), optionsDropdown.render());

					ui.showModal(modalTitle, [
						createField(_('Type'), typeSelect),
						bindSourceField,
						volumeSourceField,
						pathField = createField(_('Mount Path'),
							pathInput = E('input', {
								'type': 'text',
								'class': 'cbi-input-text',
								'placeholder': _('/mnt/path'),
								'value': initialPath
							})
						),
						tmpfsSizeField,
						tmpfsModeField,
						tmpfsOptsField,
						optionsField,
						E('div', { 'class': 'right' }, [
							E('button', {
								'class': 'cbi-button',
								'click': ui.hideModal
							}, [_('Cancel')]),
							' ',
							E('button', {
								'class': 'cbi-button cbi-button-positive',
								'click': ui.createHandlerFn(view, () => {
									const selectedType = typeSelect.value;
									const sourcePath = selectedType === 'bind'
										? (bindPicker.getValue() || '').trim()
										: (selectedType === 'volume'
											? (volumeNameInput.value || '').trim()
											: (selectedType === 'tmpfs' ? '@tmpfs' : '@image'));
									const subpathVal = (selectedType === 'image') ? (subpathInput?.value || '').trim() : '';
									const mountPath = (selectedType === 'image') ? subpathVal : pathInput.value.trim();
									let selectedOptions;
									if (selectedType === 'image') {
										selectedOptions = subpathVal ? ('subpath=' + subpathVal) : '';
									} else if (selectedType === 'tmpfs') {
										const opts = [];
										const sizeValRaw = (tmpfsSizeInput?.value || '').trim();
										const modeValRaw = (tmpfsModeInput?.value || '').trim();
										const extraVal = (tmpfsOptsInput?.value || '').trim();
										const parsedSize = sizeValRaw ? view.parseMemory(sizeValRaw) : undefined;
										const parsedMode = view.rwxToMode(modeValRaw);
										if (parsedSize) opts.push('size=' + parsedSize);
										else if (sizeValRaw) opts.push('size=' + sizeValRaw); // fallback if parse fails
										if (parsedMode !== undefined) opts.push('mode=' + parsedMode);
										if (extraVal) opts.push(...extraVal.split(',').map(o => o.trim()).filter(Boolean));
										selectedOptions = opts.join(',');
									} else {
										selectedOptions = optionsDropdown.getValue().join(',');
									}

									if (!sourcePath) {
										ui.addTimeLimitedNotification(null, [_('Please choose a directory or enter a volume name')], 3000, 'warning');
										return;
									}

									if (selectedType !== 'image' && !mountPath) {
										ui.addTimeLimitedNotification(null, [_('Please enter a mount path')], 3000, 'warning');
										return;
									}
									if (selectedType === 'image' && !subpathVal) {
										ui.addTimeLimitedNotification(null, [_('Please enter a subpath')], 3000, 'warning');
										return;
									}
									if (selectedType === 'tmpfs' && !mountPath) {
										ui.addTimeLimitedNotification(null, [_('Please enter a mount path')], 3000, 'warning');
										return;
									}

									ui.hideModal();

									const currentVolumes = view.map.data.get('json', 'container', 'volume') || [];
									const volumeEntry = selectedOptions ? (sourcePath + ':' + mountPath + ':' + selectedOptions) : (sourcePath + ':' + mountPath);
									let updatedVolumes;
									if (isEdit) {
										updatedVolumes = [...currentVolumes];
										updatedVolumes[index] = volumeEntry;
									} else {
										updatedVolumes = Array.isArray(currentVolumes) ? [...currentVolumes, volumeEntry] : [volumeEntry];
									}
									view.map.data.set('json', 'container', 'volume', updatedVolumes);

									return view.map.parse().catch(() => {}).then(() => view.map.render());
								})
							}, [isEdit ? _('Update') : _('Add')])
						])
					]);

					toggleSources();
					typeSelect.addEventListener('change', toggleSources);
				});
			};


			return E('div', { 'class': 'cbi-dynlist' }, [
				...(c_volumes.length > 0 ? c_volumes.map((v, idx) => E('div', {
					'class': 'cbi-dynlist-item',
					'style': 'display: flex; justify-content: space-between; align-items: center; padding: 8px 5px; margin-bottom: 8px; gap: 10px;'
				}, [
					E('span', {
						'style': 'cursor: pointer; flex: 1;',
						'click': ui.createHandlerFn(view, () => {
							showVolumeModal(idx, v);
						})
					}, v),
					E('button', {
						'style': 'padding: 5px; color: #c44;',
						'class': 'cbi-button-negative remove',
						'title': _('Delete this volume mount'),
						'click': ui.createHandlerFn(view, () => {
							const currentVolumes = view.map.data.get('json', 'container', 'volume') || [];
							const updatedVolumes = currentVolumes.filter((_, i) => i !== idx);
							view.map.data.set('json', 'container', 'volume', updatedVolumes);
							return view.map.parse().catch(() => {}).then(() => view.map.render());
						})
					}, ['✕'])
				])) : [E('div', { 'style': 'padding: 5px; color: #999;' }, _('No volumes available'))]),
				E('button', {
					'class': 'cbi-button',
					'click': ui.createHandlerFn(view, () => {
						showVolumeModal(null, null);
					})
				}, [_('Add Mount')])
			]);
		};
		o.rmempty = true;

		o = s.option(form.DynamicList, 'publish', _('Exposed Ports(-p)'),
			_("Publish container's port(s) to the host"));
		o.rmempty = true;
		o.placeholder='2200:22/tcp';

		o = s.option(form.Value, 'command', _('Run command'));
		o.rmempty = true;
		o.placeholder='/bin/sh init.sh';

		o = s.option(form.Flag, 'advanced', _('Advanced'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;

		o = s.option(form.Value, 'hostname', _('Host Name'),
			_('The hostname to use for the container'));
		o.rmempty = true;
		o.placeholder='/bin/sh init.sh';
		o.depends('advanced', 1);

		o = s.option(form.Flag, 'publish_all', _('Exposed All Ports(-P)'),
			_("Allocates an ephemeral host port for all of a container's exposed ports"));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'device', _('Device(--device)'),
			_('Add host device to the container'));
		o.rmempty = true;
		o.placeholder='/dev/sda:/dev/xvdc:rwm';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'tmpfs', _('Tmpfs(--tmpfs)'),
			_('Mount tmpfs directory'));
		o.rmempty = true;
		o.placeholder='/run:rw,noexec,nosuid,size=65536k';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'sysctl', _('Sysctl(--sysctl)'),
			_('Sysctls (kernel parameters) options'));
		o.rmempty = true;
		o.placeholder='net.ipv4.ip_forward=1';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'cap_add', _('CAP-ADD(--cap-add)'),
			_('A list of kernel capabilities to add to the container'));
		o.rmempty = true;
		o.placeholder='NET_ADMIN';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'entrypoint', _('Entrypoint(--entrypoint)'),
			_('Overrides the entrypoint of the image. Use double quotes around arguments that contain spaces'));
		o.rmempty = true;
		o.placeholder = '/docker-entrypoint.sh';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'workdir', _('Working directory(-w)'),
			_('The working directory inside the container'));
		o.rmempty = true;
		o.placeholder = '/app';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'label', _('Labels(-l)'),
			_('Metadata labels for the container (format: key=value)'));
		o.rmempty = true;
		o.placeholder = 'com.example.group=web';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'add_host', _('Extra hosts(--add-host)'),
			_('Add a custom host-to-IP mapping to /etc/hosts (format: host:ip)'));
		o.rmempty = true;
		o.placeholder = 'host.docker.internal:host-gateway';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'cap_drop', _('CAP-DROP(--cap-drop)'),
			_('A list of kernel capabilities to remove from the container'));
		o.rmempty = true;
		o.placeholder = 'MKNOD';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'security_opt', _('Security options(--security-opt)'),
			_('Security options for the container'));
		o.rmempty = true;
		o.placeholder = 'no-new-privileges';
		o.depends('advanced', 1);

		o = s.option(form.Flag, 'auto_remove', _('Auto remove(--rm)'),
			_('Delete the container as soon as it stops. Cannot be combined with a restart policy'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;
		o.depends('advanced', 1);

		o = s.option(form.ListValue, 'cgroupns', _('Cgroup namespace(--cgroupns)'),
			_('Cgroup namespace mode of the container. "host" gives access to the cgroup hierarchy of the host'));
		o.rmempty = true;
		o.value('', _('Default'));
		o.value('host', 'host');
		o.value('private', 'private');
		o.default = '';
		o.depends('advanced', 1);

		o = s.option(form.ListValue, 'pid', _('PID namespace(--pid)'),
			_('"host" shares the process ID namespace of the host with the container'));
		o.rmempty = true;
		o.value('', _('Default'));
		o.value('host', 'host');
		o.default = '';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'shm_size', _('Shared memory size(--shm-size)'),
			_('Size of /dev/shm (format: <number>[<unit>], unit can be b, k, m or g). Docker\'s default is 64m'));
		o.rmempty = true;
		o.placeholder = '1g';
		o.depends('advanced', 1);
		o.validate = function(section_id, value) {
			if (!value) return true;
			return SHM_PATTERN.test(String(value).trim()) ? true
				: _('Invalid shared memory size "%s": use a number with an optional unit (b, k, m or g).').format(value);
		};

		o = s.option(form.DynamicList, 'ulimit', _('Ulimits(--ulimit)'),
			_('Resource limits of the container (format: name=soft[:hard])'));
		o.rmempty = true;
		o.placeholder = 'nofile=65536:65536';
		o.depends('advanced', 1);
		o.validate = function(section_id, value) {
			const bad = parseUlimits(value).bad;
			return bad.length ? _('Invalid ulimit "%s": use name=soft[:hard], for example nofile=65536:65536.').format(bad[0]) : true;
		};

		o = s.option(form.Value, 'mac_address', _('MAC address(--mac-address)'),
			_('Fixed MAC address of the container on its network'));
		o.rmempty = true;
		o.datatype = 'macaddr';
		o.placeholder = '02:42:ac:11:00:02';
		o.depends('advanced', 1);

		o = s.option(form.Flag, 'init', _('Init process(--init)'),
			_('Run an init process inside the container that forwards signals and reaps zombie processes'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;
		o.depends('advanced', 1);

		o = s.option(form.Flag, 'read_only', _('Read-only root filesystem(--read-only)'),
			_('Mount the root filesystem of the container as read-only'));
		o.rmempty = true;
		o.disabled = 0;
		o.enabled = 1;
		o.default = 0;
		o.depends('advanced', 1);

		o = s.option(form.Value, 'cpus', _('CPUs'),
			_('Number of CPUs. Number is a fractional number. 0.000 means no limit'));
		o.rmempty = true;
		o.placeholder='1.5';
		o.datatype = 'ufloat';
		o.depends('advanced', 1);
		o.validate = function(section_id, value) {
			if (!value) return true;
			if (value > cpus_mem.numcpus) return _(`Only ${cpus_mem.numcpus} CPUs available`);
			return true;
		};

		o = s.option(form.Value, 'cpu_period', _('CPU Period'),
			_('The length of a CPU period in microseconds'));
		o.rmempty = true;
		o.datatype = 'or(and(uinteger,min(1000),max(1000000)),"0")';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'cpu_quota', _('CPU Quota'),
			_('Microseconds of CPU time that the container can get in a CPU period'));
		o.rmempty = true;
		o.datatype = 'uinteger';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'cpu_shares', _('CPU Shares Weight'),
			_('CPU shares relative weight, if 0 is set, the system will ignore the value and use the default of 1024'));
		o.rmempty = true;
		o.placeholder='1024';
		o.datatype = 'uinteger';
		o.depends('advanced', 1);

		o = s.option(form.Value, 'memory', _('Memory'),
			_('Memory limit (format: <number>[<unit>]). Number is a positive integer. Unit can be one of b, k, m, or g. Minimum is 4M'));
		o.rmempty = true;
		o.placeholder = '128m';
		o.depends('advanced', 1);
		o.write = function(section_id, value) {
			if (!value || value == 0) return 0;
			this.map.data.data[section_id].memory = view.parseMemory(value);;
			return view.parseMemory(value);
		};
		o.validate = function(section_id, value) {
			if (!value) return true;
			if (value > view.memory) return _(`Only ${view.memory} bytes available`);
			return true;
		};

		o = s.option(form.Value, 'memory_reservation', _('Memory Reservation'));
		o.depends('advanced', 1);
		o.placeholder = '128m';
		o.cfgvalue = (sid, val) => {
			const res = view.map.data.data[sid].memory_reservation;
			return res ? '%1024.2m'.format(res) : 0;
		};
		o.write = function(section_id, value) {
			if (!value || value == 0) return 0;
			this.map.data.data[section_id].memory_reservation = view.parseMemory(value);;
			return view.parseMemory(value);
		};

		o = s.option(form.Value, 'blkio_weight', _('Block IO Weight'),
			_('Block IO weight (relative weight) accepts a weight value between 10 and 1000.'));
		o.rmempty = true;
		o.placeholder='500';
		o.datatype = 'and(uinteger,min(10),max(1000))';
		o.depends('advanced', 1);

		o = s.option(form.DynamicList, 'log_opt', _('Log driver options'),
			_('The logging configuration for this container'));
		o.rmempty = true;
		o.placeholder='max-size=1m';
		o.depends('advanced', 1);

		o = s.option(form.ListValue, 'log_driver', _('Log driver'));
		o.rmempty = true;
		o.value('', _('Default (daemon)'));
		o.value('local', _('local'));
		o.value('json-file', _('json-file'));
		o.value('syslog', _('syslog'));
		o.value('none', _('none'));
		o.depends('advanced', 1);

		this.map = m;

		return m.render();

	},

	showImportDialog(network_list) {
		const view = this;
		const input = E('textarea', {
			'class': 'cbi-input-textarea',
			'rows': 8,
			'style': 'width: 100%; font-family: monospace;',
			'spellcheck': 'false'
		});
		const error = E('p', { 'class': 'alert-message warning', 'style': 'display: none;' });

		const doImport = () => {
			let parsed;
			try {
				parsed = parseDockerRunCommand(input.value, {
					networks: (Array.isArray(network_list) ? network_list : []).map(n => n?.Name).filter(Boolean),
					rwxToMode: (val) => view.rwxToMode(val),
					parseMemory: (val) => view.parseMemory(val)
				});
			} catch (err) {
				error.textContent = err?.message || String(err);
				error.style.display = '';
				return;
			}
			ui.hideModal();
			view.applyImportedValues(parsed);
		};

		ui.showModal(_('Import from docker run command'), [
			E('p', {}, _('Paste a "docker run" or "docker create" command. The values found in it replace the current content of the form.')),
			input,
			error,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'cbi-button', 'click': ui.hideModal }, [_('Cancel')]),
				' ',
				E('button', { 'class': 'cbi-button cbi-button-positive', 'click': doImport }, [_('Import')])
			])
		]);
		input.focus();
	},

	applyImportedValues(parsed) {
		const view = this;
		const values = parsed.values;
		const advancedKeys = ['hostname', 'publish_all', 'device', 'tmpfs', 'sysctl', 'cap_add', 'cap_drop', 'security_opt',
			'add_host', 'auto_remove', 'cgroupns', 'pid', 'shm_size', 'ulimit', 'mac_address', 'init', 'read_only', 'entrypoint', 'workdir', 'label', 'cpus', 'cpu_period', 'cpu_quota', 'cpu_shares',
			'memory', 'memory_reservation', 'blkio_weight', 'log_opt', 'log_driver'];
		const isSet = (val) => Array.isArray(val) ? val.length > 0 : !!val;

		for (const [key, val] of Object.entries(values))
			view.map.data.set('json', 'container', key, val);
		view.map.data.set('json', 'container', 'ipv6_lla', '');
		view.map.data.set('json', 'container', 'advanced', advancedKeys.some(k => isSet(values[k])) ? 1 : 0);

		/* from now on this is a new container, not a copy of an existing one */
		view.isDuplicate = false;

		return view.map.render().then(() => {
			const skipped = parsed.ignored || [];
			const notes = parsed.notes || [];
			if (!skipped.length && !notes.length) {
				view.showNotification(_('Import from docker run command'), _('The form was filled in from the command.'), 4000, 'success');
				return;
			}

			ui.showModal(_('Import from docker run command'), [
				E('p', {}, _('The form was filled in from the command. Please check the following points:')),
				notes.length ? E('ul', {}, notes.map(n => E('li', {}, n))) : '',
				skipped.length ? E('p', {}, _('Options that this form does not support and that were ignored:')) : '',
				skipped.length ? E('pre', { 'style': 'white-space: pre-wrap; word-break: break-word;' }, skipped.join('\n')) : '',
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'cbi-button cbi-button-positive', 'click': ui.hideModal }, [_('Close')])
				])
			]);
		});
	},

	handleSave(ev) {
		ev?.preventDefault();
		const view = this; // Capture the view context
		const map = this.map;
		if (!map)
			return Promise.reject(new Error(_('Form is not ready yet.')));

		const listToKv = view.listToKv;

		const toBool = (val) => (val === 1 || val === '1' || val === true);
		const toInt = (val) => val ? Number.parseInt(val) : undefined;
		const toFloat = (val) => val ? Number.parseFloat(val) : undefined;
		/* DynamicList values -> trimmed non-empty strings, undefined when there are none */
		const asList = (val) => {
			const list = (Array.isArray(val) ? val : (val ? [val] : []))
				.filter(x => typeof x === 'string' && x.trim().length > 0)
				.map(x => x.trim());
			return list.length ? list : undefined;
		};
		/* same word splitting as the "Run command" field: double quotes group words */
		const parseArgs = (str) => {
			const words = (typeof str === 'string' && str.trim())
				? (str.match(/(?:[^\s\"]+|\"[^\"]*\")+/g) || []).map(arg => arg.replace(/^\"|\"$/g, ''))
				: [];
			return words.length ? words : undefined;
		};

		return map.parse()
			.then(() => {
				const get = (opt) => map.data.get('json', 'container', opt);
				const name = get('name');
				const log_driver = get('log_driver');
				const pull = toBool(get('pull'));
				const network = get('network') || 'bridge';
				const network_aliases = get('network_aliases');
				const publish = get('publish');
				const command = get('command');
				// const publish_all = toBool(get('publish_all'));
				const device = get('device');
				const tmpfs = get('tmpfs');
				const sysctl = get('sysctl');
				const log_opt = get('log_opt');
				const shmRaw = get('shm_size');
				/* an imported value is still "512m": the field's write() only runs when it is edited */
				const memRaw = String(get('memory') || '').trim();
				const ulimits = parseUlimits(get('ulimit'));

				const createBody = {
					Hostname: get('hostname'),
					User: get('user'),
					AttachStdin: toBool(get('interactive')),
					Tty: toBool(get('tty')),
					OpenStdin: toBool(get('interactive')),
					Env: get('env'),
					Cmd: command ? (command.match(/(?:[^\s"]+|"[^"]*")+/g) || []).map(arg => arg.replace(/^"|"$/g, '')) : null,
					Image: get('image'),
					Entrypoint: parseArgs(get('entrypoint')),
					WorkingDir: get('workdir') || undefined,
					Labels: Object.keys(listToKv(get('label'))).length ? listToKv(get('label')) : undefined,
					HostConfig: {
						CpuShares: toInt(get('cpu_shares')),
						Memory: (memRaw && SHM_PATTERN.test(memRaw)) ? Math.floor(view.parseMemory(memRaw)) : undefined,
						MemoryReservation: toInt(get('memory_reservation')),
						BlkioWeight: toInt(get('blkio_weight')),
						CapAdd: get('cap_add'),
						CapDrop: asList(get('cap_drop')),
						SecurityOpt: asList(get('security_opt')),
						ExtraHosts: asList(get('add_host')),
						AutoRemove: toBool(get('auto_remove')),
						CgroupnsMode: get('cgroupns') || undefined,
						PidMode: get('pid') || undefined,
						ShmSize: (shmRaw && SHM_PATTERN.test(String(shmRaw).trim())) ? view.parseMemory(String(shmRaw).trim()) : undefined,
						Ulimits: ulimits.list.length ? ulimits.list : undefined,
						Init: toBool(get('init')) || undefined,
						ReadonlyRootfs: toBool(get('read_only')) || undefined,
						CpuPeriod: toInt(get('cpu_period')),
						CpuQuota: toInt(get('cpu_quota')),
						NanoCPUs: toFloat(get('cpus')) * (10 ** 9),
						Devices: device ? device
							.filter(d => d && typeof d === 'string' && d.trim().length > 0)
							.map(d => {
							const parts = d.split(':');
							return {
								PathOnHost: parts[0],
								PathInContainer: parts[1] || parts[0],
								CgroupPermissions: parts[2] || 'rwm'
							};
						}) : undefined,
						LogConfig: log_driver ? {
							Type: log_driver,
							Config: listToKv(log_opt)
						} : (log_opt ? {
							Type: 'json-file',
							Config: listToKv(log_opt)
						} : undefined),
						NetworkMode: network,
						PortBindings: publish ? (
							(Array.isArray(publish) ? publish : [publish])
							.filter(p => p && typeof p === 'string' && p.trim().length > 0)
							.map(p => {
								// hostIp:hostPort:cPort/proto (e.g. 192.168.1.100:8080:80/tcp)
								const m = p.match(/^([^:]+):(\d+):(\d+)(?:\/(tcp|udp|sctp))?$/);
								if (m) {
									const hostIp   = m[1];
									const hostPort = m[2];
									const cPort    = m[3];
									const proto    = m[4] || 'tcp';
									return [`${cPort}/${proto}`, [{ HostIp: hostIp, HostPort: hostPort }]];
								}
								// [ipv6]:hostPort:cPort/proto (e.g. [::1]:8080:80/tcp)
								const m6 = p.match(/^\[([^\]]+)\]:(\d+):(\d+)(?:\/(tcp|udp|sctp))?$/);
								if (m6) {
									const hostIp   = m6[1];
									const hostPort = m6[2];
									const cPort    = m6[3];
									const proto    = m6[4] || 'tcp';
									return [`${cPort}/${proto}`, [{ HostIp: hostIp, HostPort: hostPort }]];
								}
								// hostPort:cPort/proto (e.g. 8080:80/tcp)
								const m2 = p.match(/^(\d+):(\d+)(?:\/(tcp|udp|sctp))?$/);
								if (m2) {
									const hostPort = m2[1];
									const cPort    = m2[2];
									const proto    = m2[3] || 'tcp';
									return [`${cPort}/${proto}`, [{ HostPort: hostPort }]];
								}
								return null;
							}).filter(Boolean)
							/* one container port can have several host bindings: collect them all */
							.reduce((all, [port, bindings]) => {
								all[port] = (all[port] || []).concat(bindings);
								return all;
							}, {})
						) : undefined,
						Mounts: undefined,
						Links: get('link'),
						Privileged: toBool(get('privileged')),
						PublishAllPorts: toBool(get('publish_all')),
						RestartPolicy: { Name: get('restart_policy') },
						Dns: get('dns'),
						Tmpfs: tmpfs ? Object.fromEntries(
							(Array.isArray(tmpfs) ? tmpfs : [tmpfs])
							.filter(t => t && typeof t === 'string' && t.trim().length > 0)
							.map(t => {
								const parts = t.split(':');
								return [parts[0], parts[1] || ''];
							})
						) : undefined,
						Sysctls: sysctl ? listToKv(sysctl) : undefined,
					},
					NetworkingConfig: {
						EndpointsConfig: { [network]: { 
							IPAMConfig: { IPv4Address: get('ipv4') || null, IPv6Address: get('ipv6') || null },
							MacAddress: get('mac_address') || undefined,
							Aliases: network_aliases ? network_aliases.split(',').map(a => a.trim()).filter(Boolean) : null
						} },
					}
				};

				// Parse volume entries and populate Mounts
				const volumeEntries = get('volume') || [];
				const volumeNames = new Set((view.volumes || []).map(v => v.Name));
				const volumeIds = new Set((view.volumes || []).map(v => v.Id));
				const mounts = [];
				for (const entry of volumeEntries) {
					let e = typeof entry === 'string' ? entry : '';
					let f = e.split(':')?.map(e => e && e.trim() || '');
					let source = f[0];
					let target = f[1];
					let options = f[2];

					if (!options) options = '';

					// Validate source and target are not empty
					if (!source || !target) {
						console.warn('Invalid volume entry (empty source or target):', entry);
						continue;
					}

					// Infer type: '@image' => image; '@tmpfs' => tmpfs; volume by name/id; else bind
					let type = 'bind';
					if (source === '@image') {
						type = 'image';
					} else if (source === '@tmpfs') {
						type = 'tmpfs';
					} else if (volumeNames.has(source) || volumeIds.has(source) || !source.startsWith('/')) {
						/* a bind source is always an absolute path: anything else is a (possibly new) named volume */
						type = 'volume';
					}

					const mount = {
						Type: type,
						Source: source,
						Target: target,
						ReadOnly: options.split(',').includes('ro')
					};

					// Add type-specific options
					if (type === 'bind') {
						const bindOptions = {};
						const propagation = options.split(',').find(opt => 
							['rprivate', 'private', 'rshared', 'shared', 'rslave', 'slave'].includes(opt)
						);
						if (propagation) bindOptions.Propagation = propagation;
						/* like "docker run -v": create the host directory when it does not exist yet */
						bindOptions.CreateMountpoint = true;
						mount.BindOptions = bindOptions;
					} else if (type === 'volume') {
						const volumeOptions = {};
						if (options.includes('nocopy')) volumeOptions.NoCopy = true;
						if (Object.keys(volumeOptions).length > 0) mount.VolumeOptions = volumeOptions;
					} else if (type === 'image') {
						const imageOptions = {};
						const subpathOpt = options.split(',').find(opt => opt.startsWith('subpath='));
						if (subpathOpt) imageOptions.Subpath = subpathOpt.slice('subpath='.length);
						if (Object.keys(imageOptions).length > 0) mount.ImageOptions = imageOptions;
						// Image source is implied by selected container image
						mount.Source = createBody.Image;
					} else if (type === 'tmpfs') {
						const tmpfsOptions = {};
						const optsList = options.split(',').map(o => o.trim()).filter(Boolean);
						for (const opt of optsList) {
							if (opt.startsWith('size=')) tmpfsOptions.SizeBytes = toInt(opt.slice('size='.length));
							else if (opt.startsWith('mode=')) tmpfsOptions.Mode = toInt(opt.slice('mode='.length));
							else {
								if (!tmpfsOptions.Options) tmpfsOptions.Options = [];
								const kv = opt.split('=');
								if (kv.length === 2) tmpfsOptions.Options.push([kv[0], kv[1]]);
								else if (kv.length === 1) tmpfsOptions.Options.push([kv[0]]);
							}
						}
						mount.Source = '';
						if (Object.keys(tmpfsOptions).length > 0) mount.TmpfsOptions = tmpfsOptions;
					}

					mounts.push(mount);
				}
				createBody.HostConfig.Mounts = mounts.length > 0 ? mounts : undefined;

				// Clean up undefined values
				Object.keys(createBody.HostConfig).forEach(key => {
					if (createBody.HostConfig[key] === undefined)
						delete createBody.HostConfig[key];
				});

				if (!name)
					return Promise.reject(new Error(_('No name specified.')));

				if (shmRaw && !SHM_PATTERN.test(String(shmRaw).trim()))
					return Promise.reject(new Error(_('Invalid shared memory size "%s": use a number with an optional unit (b, k, m or g).').format(shmRaw)));

				if (memRaw && !SHM_PATTERN.test(memRaw))
					return Promise.reject(new Error(_('Invalid memory size "%s": use a number with an optional unit (b, k, m or g).').format(memRaw)));

				if (ulimits.bad.length)
					return Promise.reject(new Error(_('Invalid ulimit "%s": use name=soft[:hard], for example nofile=65536:65536.').format(ulimits.bad[0])));

				if (toBool(get('auto_remove')) && get('restart_policy') && get('restart_policy') !== 'no')
					return Promise.reject(new Error(_('Auto remove cannot be combined with a restart policy: set the restart policy to "No".')));

				return { name, createBody, pull };
			})
			.then(({ name, createBody, pull }) => dm2.image_list().then(res => {
				let image = createBody.Image;
				if (!image) return true;
				if (!image.includes('@') && !image.startsWith('sha256:')) {
					if (image.lastIndexOf(':') <= image.lastIndexOf('/'))
						image += ':latest';
					createBody.Image = image;
				}
				const exists = (res.body || []).some(img => img.Id === image || (Array.isArray(img.RepoTags) && img.RepoTags.includes(image)));
				if (exists && !pull) return true;
				const lastColon = image.lastIndexOf(':');
				const query = (!image.includes('@') && lastColon > image.lastIndexOf('/'))
					? { fromImage: image.slice(0, lastColon), tag: image.slice(lastColon + 1) }
					: { fromImage: image };
				return view.pullImageWithProgress(query);
			}).then(pulled => pulled === false ? false : view.executeDockerAction(
				dm2.container_create,
				{ query: { name: name }, body: createBody },
				_('Create container'),
				{
					showOutput: false,
					showSuccess: false,
					onSuccess: (response) => {
						const isDuplicate = view.isDuplicate && view.duplicateContainer;
						const msgTitle = isDuplicate ? _('Container duplicated') : _('Container created');
						const msgText = isDuplicate ? 
							_('New container duplicated from ') + view.duplicateContainer.Name?.substring(1) : 
							_('New container has been created.');

						if (response?.body?.Warnings) {
							view.showNotification(msgTitle + _(' with warnings'), response?.body?.Warning || msgText, 5000, 'warning');
						} else {
							view.showNotification(msgTitle, msgText, 4000, 'success');
						}
						window.location.href = `${this.dockerman_url}/containers`;
					}
				}
			)))
			.catch((err) => {
				view.showNotification(_('Create container failed'), err?.message || String(err), 7000, 'error');
				return false;
			});
	},

	handleSaveApply: null,
	handleReset: null,

});
