package com.example;

public class Probe {
    public static final String LOOKS_LIKE_A_TYPE = "Lcom/example/LooksLikeType;";

    public Object make() {
        return new Referenced();
    }
}
