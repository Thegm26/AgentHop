"""Small, cached Linux resource snapshot for Masterview."""

import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

PROC = Path("/proc")
LOCK = threading.Lock()
cached = None
sampled_at = 0.0


def percent(used, total):
    return round(100 * used / total) if total else None


def process_label(pid, name):
    if name.startswith("python"):
        try:
            for part in (PROC / pid / "cgroup").read_text().split("/"):
                if part.strip().startswith("agenthop-") and part.strip().endswith(".service"):
                    return part.strip().removesuffix(".service")
        except OSError:
            pass
    return name


def cpu_sample():
    ticks = list(map(int, (PROC / "stat").read_text().splitlines()[0].split()[1:9]))
    processes = {}
    for path in PROC.glob("[0-9]*/stat"):
        try:
            line = path.read_text()
            end = line.rindex(")")
            fields = line[end + 2:].split()
            processes[(path.parent.name, fields[19])] = (
                line[line.index("(") + 1:end], int(fields[11]) + int(fields[12]),
                int(fields[21]) * os.sysconf("SC_PAGE_SIZE"),
            )
        except (OSError, ValueError, IndexError):
            continue
    return sum(ticks), ticks[3] + ticks[4], processes


def gpu_metrics():
    metrics = {}
    try:
        result = subprocess.run([
            "nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total",
            "--format=csv,noheader,nounits",
        ], capture_output=True, text=True, timeout=2, check=True)
        for index, line in enumerate(result.stdout.splitlines()):
            load, used, total = [int(value.strip()) for value in line.split(",")]
            suffix = f" {index + 1}" if index else ""
            metrics[f"GPU{suffix}"] = load
            metrics[f"VRAM{suffix}"] = percent(used, total)
    except (OSError, subprocess.SubprocessError, ValueError):
        metrics["GPU"] = None
    for path in Path("/sys/class/drm").glob("card*/device/gpu_busy_percent"):
        try:
            if (path.parent / "vendor").read_text().strip() == "0x1002":
                metrics["AMD GPU"] = int(path.read_text().strip())
        except (OSError, ValueError):
            continue
    return metrics


def collect():
    total_before, idle_before, before = cpu_sample()
    time.sleep(0.35)
    total, idle, after = cpu_sample()
    elapsed = total - total_before
    memory = {line.split(":")[0]: int(line.split()[1]) * 1024
              for line in (PROC / "meminfo").read_text().splitlines()}
    disk = shutil.disk_usage("/")
    cpu_users = []
    ram_users = []
    for key, (name, ticks, rss) in after.items():
        if key in before and elapsed > 0:
            usage = percent(max(0, ticks - before[key][1]), elapsed)
            if usage:
                cpu_users.append({"name": process_label(key[0], name), "value": usage})
        if rss > 0:
            ram_users.append({"name": process_label(key[0], name), "value": round(rss / 1024**2)})
    metrics = {"CPU": percent(elapsed - (idle - idle_before), elapsed),
               "RAM": percent(memory["MemTotal"] - memory["MemAvailable"], memory["MemTotal"]),
               "Swap": percent(memory["SwapTotal"] - memory["SwapFree"], memory["SwapTotal"]),
               "Disk": percent(disk.used, disk.used + disk.free)}
    metrics.update(gpu_metrics())
    return {"metrics": metrics,
            "cpu": sorted(cpu_users, key=lambda row: row["value"], reverse=True)[:3],
            "ram": sorted(ram_users, key=lambda row: row["value"], reverse=True)[:3]}


def system_resources():
    global cached, sampled_at
    with LOCK:
        if cached is None or time.monotonic() - sampled_at >= 5:
            cached = collect()
            sampled_at = time.monotonic()
        return cached
