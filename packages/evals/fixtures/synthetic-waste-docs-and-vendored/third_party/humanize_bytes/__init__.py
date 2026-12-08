# humanize_bytes 1.4.0 - vendored copy, MIT License, (c) Example Authors.
# Update with scripts/vendor.py. Do not edit by hand.

_UNITS = ("B", "KB", "MB", "GB", "TB", "PB")


def humanize(num_bytes, precision=1):
    """Return a short human-readable size, such as '12.4 MB'."""
    if num_bytes < 0:
        raise ValueError("size must not be negative")
    size = float(num_bytes)
    for unit in _UNITS:
        if size < 1024 or unit == _UNITS[-1]:
            if unit == "B":
                return "%d %s" % (size, unit)
            return "%.*f %s" % (precision, size, unit)
        size /= 1024
    return "%d B" % num_bytes


def parse(text):
    """Parse a size such as '12.4 MB' back into bytes."""
    value, _, unit = text.strip().partition(" ")
    unit = unit.upper() or "B"
    if unit not in _UNITS:
        raise ValueError("unknown unit: %s" % unit)
    return int(float(value) * 1024 ** _UNITS.index(unit))
