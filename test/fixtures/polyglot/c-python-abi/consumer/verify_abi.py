import ctypes
import hashlib
import json
import os
import sys


class OrderAbiV1(ctypes.Structure):
    _fields_ = [
        ("abi_version", ctypes.c_int32),
        ("order_id", ctypes.c_int32),
        ("amount_cents", ctypes.c_int64),
    ]


class OrderAbiV2(ctypes.Structure):
    _fields_ = [
        ("abi_version", ctypes.c_int32),
        ("order_id", ctypes.c_int32),
        ("amount_cents", ctypes.c_int64),
        ("source_revision_code", ctypes.c_int32),
    ]


def main() -> int:
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: verify_abi.py <so_path> <expected_version:1|2>\n")
        return 2

    so_path = sys.argv[1]
    expected_version = int(sys.argv[2])

    # Verify the consumer cannot see any C source files in its working directory
    for entry in os.listdir("."):
        if entry.endswith(".c") or entry.endswith(".h"):
            sys.stderr.write(f"ISOLATION_VIOLATION: C source visible to consumer: {entry}\n")
            return 3

    with open(so_path, "rb") as f:
        loaded_sha256 = hashlib.sha256(f.read()).hexdigest()

    lib = ctypes.CDLL(so_path)
    lib.openbuff_abi_version.restype = ctypes.c_int32
    lib.openbuff_struct_size.restype = ctypes.c_size_t
    lib.openbuff_amount_offset.restype = ctypes.c_size_t

    actual_version = lib.openbuff_abi_version()
    actual_size = lib.openbuff_struct_size()
    actual_amount_offset = lib.openbuff_amount_offset()

    struct_cls = OrderAbiV1 if expected_version == 1 else OrderAbiV2
    expected_size = ctypes.sizeof(struct_cls)
    expected_amount_offset = struct_cls.amount_cents.offset

    errors = []
    if actual_version != expected_version:
        errors.append(f"ABI version mismatch: expected {expected_version}, got {actual_version}")
    if actual_size != expected_size:
        errors.append(f"Struct size mismatch: expected {expected_size}, got {actual_size}")
    if actual_amount_offset != expected_amount_offset:
        errors.append(f"amount_cents offset mismatch: expected {expected_amount_offset}, got {actual_amount_offset}")

    total = None
    if not errors:
        lib.openbuff_compute_total.argtypes = [ctypes.POINTER(struct_cls), ctypes.c_int32]
        lib.openbuff_compute_total.restype = ctypes.c_int64
        if expected_version == 1:
            rec = OrderAbiV1(abi_version=1, order_id=100, amount_cents=2500)
        else:
            rec = OrderAbiV2(abi_version=2, order_id=100, amount_cents=2500, source_revision_code=7)
        total = lib.openbuff_compute_total(ctypes.byref(rec), 3)
        if total != 7500:
            errors.append(f"Behavior mismatch: expected total 7500, got {total}")

    report = {
        "loadedSha256": loaded_sha256,
        "expectedVersion": expected_version,
        "actualVersion": actual_version,
        "expectedSize": expected_size,
        "actualSize": actual_size,
        "expectedAmountOffset": expected_amount_offset,
        "actualAmountOffset": actual_amount_offset,
        "computedTotal": total,
        "passed": len(errors) == 0,
        "errors": errors,
    }
    sys.stdout.write(json.dumps(report) + "\n")
    return 0 if len(errors) == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
