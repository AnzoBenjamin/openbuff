#include <stdint.h>
#include <stddef.h>

typedef struct {
    int32_t abi_version;
    int32_t order_id;
    int64_t amount_cents;
} OrderAbiV1;

int32_t openbuff_abi_version(void) {
    return 1;
}

size_t openbuff_struct_size(void) {
    return sizeof(OrderAbiV1);
}

size_t openbuff_amount_offset(void) {
    return offsetof(OrderAbiV1, amount_cents);
}

int64_t openbuff_compute_total(const OrderAbiV1 *order, int32_t qty) {
    if (!order || order->abi_version != 1) return -1;
    return order->amount_cents * (int64_t)qty;
}
