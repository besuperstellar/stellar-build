// A C++ library that exports the symbols a C fixture can't: g++ emits the static inside an inline
// function with STB_GNU_UNIQUE binding, and std::vector<std::string> as weak template code.
#include <string>
#include <vector>

inline int &stellar_counter() {
  static int counter = 0;
  return counter;
}

int stellar_count() { return ++stellar_counter(); }

std::vector<std::string> stellar_names(int count) {
  std::vector<std::string> names;
  for (int index = 0; index < count; index += 1) {
    names.push_back("name " + std::to_string(index));
  }
  return names;
}
