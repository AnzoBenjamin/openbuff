#include <stdint.h>
#include <stddef.h>

typedef struct {
    int32_t abi_version;
    int32_t order_id;
    int64_t amount_cents;
    int32_t source_revision_code;
} OrderAbiV2;

int32_t openbuff_abi_version(void) {
    return 2;
}

size_t openbuff_struct_size(void) {
    return sizeof(OrderAbiV2);
}

size_t openbuff_amount_offset(void) {
    return offsetof(OrderAbiV2, amount_cents);
}

size_t openbuff_revision_offset(void) {
    return offsetof(OrderAbiV2, source_revision_code);
}

int64_t openbuff_compute_total(const OrderAbiV2 *order, int32_t qty) {
    if (!order || order->abi_version != 2 || order->source_revision_code <= 0) return -1;
    return order->amount_cents * (int64_t)qty;
}
