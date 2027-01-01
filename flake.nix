{
  description = "Development shell for the distributed nix-ci-build workflow";

  inputs.nixpkgs.url = "github:nix-ocaml/nix-overlays";

  outputs =
    { nixpkgs, ... }:
    {
      # Small, sandboxed integration packages. Each consumer selects one
      # output of the same derivation. The third package can start at once.
      checks = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          mk =
            name: outputs: dependencies:
            derivation {
              inherit system outputs dependencies;
              name = "nix-ci-example-${name}";
              builder = "${pkgs.bash}/bin/bash";
              args = [
                "-eu"
                "-c"
                ''
                  for dependency in $dependencies; do
                    read -r value < "$dependency"
                    test "$value" = shared
                  done
                  for output in $outputs; do
                    printf '%s\n' "${name}" > "''${!output}"
                  done
                ''
              ];
            };
          shared = mk "shared" [ "out" "dev" ] [ ];
        in
        {
          first = mk "first" [ "out" ] [ shared.out ];
          second = mk "second" [ "out" ] [ shared.dev ];
          independent = mk "independent" [ "out" ] [ ];
        }
      );

      devShells = nixpkgs.lib.genAttrs nixpkgs.lib.systems.flakeExposed (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.nodejs_24
              pkgs.actionlint
            ];
          };
        }
      );
    };
}
