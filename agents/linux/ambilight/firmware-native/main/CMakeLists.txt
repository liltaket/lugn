idf_component_register(
    SRCS "main.c" "ws2812_hspi.c" "lamp_hw.c" "rear.c" "dial.c" "probe.c"
    INCLUDE_DIRS "."
)

# Debug build with the hardware probe: idf.py -DLAMP15_PROBE=1 build (see README).
if(LAMP15_PROBE)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE LAMP15_PROBE=1)
endif()
