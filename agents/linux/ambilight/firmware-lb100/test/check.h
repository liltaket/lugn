#pragma once
#include <stdio.h>
static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); fails++; } } while (0)
#define DONE() do { printf("%s fails=%d\n", __FILE__, fails); return fails != 0; } while (0)
